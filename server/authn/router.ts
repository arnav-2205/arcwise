/**
 * /auth routes: email+password signup/login/logout and GitHub OAuth. Persistence goes through the AuthStore contract.
 * Every outcome writes an audit event and one structured log line (hashed IP, never a secret).
 */
import express, { Router } from 'express';
import type { Request, Response } from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AuthStore, UserRecord } from '../contracts/auth';
import type { Env } from '../config/env';
import { AppError, badRequest, conflict, unauthenticated } from '../http/errors';
import { hashPassword, validatePassword, verifyPassword } from './password';
import { publicUser } from './middleware';
import type { AttemptLimiter } from './throttle';
import { clearSessionCookie, endSession, issueSession, parseCookies, sessionCookieName, setSessionCookie } from './session';

export interface AuthRouterDeps {
  store: AuthStore;
  env: Pick<Env, 'isProd' | 'ARCWISE_BASE_URL' | 'ARCWISE_SESSION_SECRET' | 'GITHUB_CLIENT_ID' | 'GITHUB_CLIENT_SECRET' | 'ARCWISE_GUEST'>;
  log: Logger;
  limiter: AttemptLimiter;
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  now?: () => Date;
  /**
   * Receives the GitHub access token after a successful OAuth login. The default is to DISCARD it: the AuthStore contract
   * has no token column, and a token must not be persisted without an encryption key. The lead may pass a callback that
   * seals it (server/engine/gate/crypto) when ARCWISE_ENCRYPTION_KEY is set.
   */
  onGithubToken?: (userId: string, token: string) => void | Promise<void>;
}

const LOGIN_FAILED = 'That email and password do not match an account.';
const THROTTLED = 'Too many attempts. Wait a few minutes and try again.';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const signupBody = z.object({
  email: z.string().max(320),
  password: z.string().max(1024),
  name: z.string().max(200).optional(),
  next: z.unknown().optional(),
});
const loginBody = z.object({ email: z.string().max(320), password: z.string().max(1024), next: z.unknown().optional() });

const normEmail = (e: string): string => e.trim().toLowerCase();

/** Only same-site absolute paths are valid redirect targets. */
export function safeNext(n: unknown): string {
  if (typeof n !== 'string' || n.length > 500) return '/';
  // eslint-disable-next-line no-control-regex -- control characters in a redirect target are rejected on purpose.
  if (!n.startsWith('/') || n.startsWith('//') || n.includes('\\') || /[\u0000-\u001f\u007f]/.test(n)) return '/';
  return n;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const { store, env, log, limiter } = deps;
  const now = deps.now ?? (() => new Date());
  const doFetch = deps.fetch ?? fetch;
  const secret =
    env.ARCWISE_SESSION_SECRET && env.ARCWISE_SESSION_SECRET.length >= 32 ? env.ARCWISE_SESSION_SECRET : randomBytes(32).toString('hex');
  const stateCookie = env.isProd ? '__Host-aw_oauth_state' : 'aw_oauth_state';
  const sessionCookie = sessionCookieName(env.isProd);

  const sha = (v: string): string => createHash('sha256').update(v).digest('hex');
  const ipHash = (req: Request): string =>
    createHmac('sha256', secret)
      .update(req.ip ?? 'unknown')
      .digest('hex')
      .slice(0, 16);

  /** Audit row plus structured log; an audit failure is logged and never turns a login into a 500. */
  async function record(
    req: Request,
    eventType: string,
    outcome: string,
    userId: string | null,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    const hash = ipHash(req);
    log.info({ event: eventType, outcome, userId, ipHash: hash, requestId: req.id }, 'security event');
    try {
      await store.recordAudit({ userId, eventType, requestId: req.id, ipHash: hash, metadata: { outcome, ...metadata } });
    } catch (err) {
      log.error({ err, event: eventType }, 'audit write failed');
    }
  }

  const throttleKeys = (req: Request, email: string): string[] => [`login:ip:${ipHash(req)}`, `login:acct:${sha(email)}`];

  async function signIn(req: Request, res: Response, user: UserRecord): Promise<void> {
    const { token } = await issueSession(store, user.id, req.get('user-agent') ?? null, now());
    setSessionCookie(res, env.isProd, token);
  }

  function throttled(res: Response, waitSec: number): AppError {
    res.setHeader('Retry-After', String(waitSec));
    return new AppError('RATE_LIMITED', THROTTLED, { retryAfterSec: waitSec });
  }

  const r = Router();
  const json = express.json({ limit: '10kb' });

  r.post('/signup', json, async (req, res) => {
    const keys = [`signup:ip:${ipHash(req)}`];
    const wait = await limiter.retryAfterSec(keys);
    if (wait > 0) {
      await record(req, 'auth.signup', 'throttled', null);
      throw throttled(res, wait);
    }
    await limiter.recordFailure(keys); // every signup attempt counts: it is a rate limit, not a failure counter
    const parsed = signupBody.safeParse(req.body);
    if (!parsed.success) throw badRequest('Enter an email and a password.');
    const email = normEmail(parsed.data.email);
    if (!EMAIL.test(email) || email.length > 200) throw badRequest('Enter a valid email address.');
    const problem = validatePassword(parsed.data.password);
    if (problem) throw badRequest(problem);
    const name = (parsed.data.name ?? '').trim().slice(0, 80);
    let user: UserRecord;
    try {
      user = await store.createUser({ email, name: name || null, passwordHash: await hashPassword(parsed.data.password) });
    } catch (e) {
      if ((e as { code?: unknown }).code === 'EMAIL_TAKEN') {
        await record(req, 'auth.signup', 'email_taken', null);
        throw conflict('An account with this email already exists. Sign in instead.');
      }
      throw e;
    }
    await signIn(req, res, user);
    await record(req, 'auth.signup', 'success', user.id);
    res.json({ ok: true, next: safeNext(parsed.data.next), user: publicUser(user) });
  });

  r.post('/login', json, async (req, res) => {
    const parsed = loginBody.safeParse(req.body);
    const email = parsed.success ? normEmail(parsed.data.email) : '';
    const keys = throttleKeys(req, email);
    const wait = await limiter.retryAfterSec(keys);
    if (wait > 0) {
      await record(req, 'auth.login_failed', 'throttled', null);
      throw throttled(res, wait);
    }
    // Unknown user, GitHub-only account, malformed body: all run a full scrypt and fail with the SAME message.
    const user = parsed.success && email ? await store.findUserByEmail(email) : null;
    const ok = await verifyPassword(parsed.success ? parsed.data.password : '', user?.passwordHash);
    if (!parsed.success || !user || !ok) {
      await limiter.recordFailure(keys);
      await record(req, 'auth.login_failed', 'bad_credentials', user?.id ?? null);
      throw unauthenticated(LOGIN_FAILED);
    }
    await limiter.reset(keys.slice(1)); // clear the account counter; the IP counter keeps its history
    await signIn(req, res, user);
    await record(req, 'auth.login', 'success', user.id);
    res.json({ ok: true, next: safeNext(parsed.data.next), user: publicUser(user) });
  });

  r.post('/logout', async (req, res) => {
    const token = parseCookies(req.headers.cookie)[sessionCookie];
    await endSession(store, token);
    clearSessionCookie(res, env.isProd);
    await record(req, 'auth.logout', 'success', req.user?.id ?? null);
    if (req.accepts(['json', 'html']) === 'json') res.json({ ok: true });
    else res.redirect(303, '/');
  });

  /* ------------------------------ GitHub OAuth ------------------------------ */

  const mac = (v: string): string => createHmac('sha256', secret).update(v).digest('base64url');
  const sign = (payload: object): string => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${mac(body)}`;
  };
  function readSigned<T extends { exp: number }>(value: string | undefined): T | null {
    if (!value) return null;
    const [body, sig] = value.split('.');
    if (!body || !sig) return null;
    const want = Buffer.from(mac(body));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
      return typeof p.exp === 'number' && p.exp > now().getTime() ? p : null;
    } catch {
      return null; // a correctly signed but unparsable body cannot occur unless the secret leaked; treat as invalid
    }
  }
  const stateCookieValue = (value: string, maxAgeSec: number): string =>
    `${stateCookie}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${env.isProd ? '; Secure' : ''}`;
  const configured = (): boolean => !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
  const baseUrl = (req: Request): string | null => {
    if (env.ARCWISE_BASE_URL) return env.ARCWISE_BASE_URL.replace(/\/$/, '');
    if (env.isProd) return null; // never derive the callback from a client-controlled Host header in production
    return `${req.protocol}://${req.get('host')}`;
  };

  r.get('/github', (req, res) => {
    const base = baseUrl(req);
    if (!configured() || !base) {
      res.redirect('/?auth=not-configured');
      return;
    }
    const state = randomBytes(16).toString('hex');
    res.append('Set-Cookie', stateCookieValue(sign({ state, next: safeNext(req.query.next), exp: now().getTime() + 600_000 }), 600));
    const u = new URL('https://github.com/login/oauth/authorize');
    u.searchParams.set('client_id', env.GITHUB_CLIENT_ID ?? '');
    u.searchParams.set('redirect_uri', `${base}/auth/github/callback`);
    u.searchParams.set('scope', 'read:user');
    u.searchParams.set('state', state);
    u.searchParams.set('allow_signup', 'true');
    res.redirect(u.toString());
  });

  r.get('/github/callback', async (req, res) => {
    const st = readSigned<{ state: string; next: string; exp: number }>(parseCookies(req.headers.cookie)[stateCookie]);
    res.append('Set-Cookie', stateCookieValue('', 0)); // single use, whatever happens next
    const base = baseUrl(req);
    const code = req.query.code;
    if (!st || !base || typeof req.query.state !== 'string' || req.query.state !== st.state || typeof code !== 'string') {
      await record(req, 'auth.login_failed', 'oauth_state_invalid', null, { provider: 'github' });
      res.redirect('/?auth=failed');
      return;
    }
    try {
      const tokRes = await doFetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: `${base}/auth/github/callback`,
        }),
      });
      const tok = (await tokRes.json()) as { access_token?: string; error?: string };
      if (!tok.access_token) throw new Error(tok.error ?? 'no token');
      const ghRes = await doFetch('https://api.github.com/user', {
        signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${tok.access_token}`, accept: 'application/vnd.github+json', 'user-agent': 'arcwise' },
      });
      const gh = (await ghRes.json()) as { id?: number; login?: string; name?: string | null; avatar_url?: string | null };
      if (typeof gh.id !== 'number' || typeof gh.login !== 'string') throw new Error('no user');
      const user = await store.upsertGithubUser({
        githubId: String(gh.id),
        login: gh.login,
        name: gh.name ?? null,
        avatarUrl: gh.avatar_url ?? null,
      });
      if (deps.onGithubToken) await deps.onGithubToken(user.id, tok.access_token);
      await signIn(req, res, user);
      await record(req, 'auth.login', 'success', user.id, { provider: 'github' });
      res.redirect(safeNext(st.next));
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : 'oauth failed' }, 'github oauth failed');
      await record(req, 'auth.login_failed', 'oauth_error', null, { provider: 'github' });
      res.redirect('/?auth=failed');
    }
  });

  return r;
}
