import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { authenticate, requireUser } from '../../../server/authn/middleware';
import { createAuthRouter, safeNext } from '../../../server/authn/router';
import type { AuthRouterDeps } from '../../../server/authn/router';
import { hashToken } from '../../../server/authn/session';
import { MemoryAttemptLimiter } from '../../../server/authn/throttle';
import { errorHandler } from '../../../server/http/errors';
import { createLogger } from '../../../server/http/logger';
import { requestId } from '../../../server/http/requestId';
import { FakeAuthStore } from '../../support/fakeAuthStore';

const PASSWORD = 'correct horse battery';
const baseEnv = {
  isProd: false,
  ARCWISE_BASE_URL: undefined,
  ARCWISE_SESSION_SECRET: 's'.repeat(40),
  GITHUB_CLIENT_ID: undefined,
  GITHUB_CLIENT_SECRET: undefined,
  ARCWISE_GUEST: false,
} as AuthRouterDeps['env'];

function build(over: Partial<AuthRouterDeps> = {}, clock?: { now: number }) {
  const store = over.store instanceof FakeAuthStore ? over.store : new FakeAuthStore();
  const limiter = over.limiter ?? new MemoryAttemptLimiter({ now: () => clock?.now ?? Date.now() });
  const logLines: string[] = [];
  const log = createLogger('info', { write: (s: string) => void logLines.push(s) });
  const app = express();
  app.use(requestId());
  app.use(authenticate({ store, isProd: over.env?.isProd ?? false, log }));
  app.use('/auth', createAuthRouter({ store, env: baseEnv, log, limiter, ...over }));
  app.get('/me', requireUser(), (req, res) => res.json({ id: req.user?.id }));
  app.use(errorHandler(log));
  return { app, store, limiter, logLines };
}

const cookieOf = (res: request.Response, name = 'aw_session'): string => {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find(c => c.startsWith(`${name}=`));
  if (!raw) throw new Error(`no ${name} cookie`);
  return raw.split(';')[0];
};

describe('signup', () => {
  it('creates the user, hashes the password, sets a session cookie and a working session', async () => {
    const { app, store } = build();
    const res = await request(app).post('/auth/signup').send({ email: ' New@Example.COM ', password: PASSWORD, name: 'N' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email: 'new@example.com', name: 'N' });
    expect(JSON.stringify(res.body)).not.toContain('scrypt$');
    const user = [...store.users.values()][0];
    expect(user.passwordHash).toMatch(/^scrypt\$32768\$8\$1\$/);
    const me = await request(app).get('/me').set('Cookie', cookieOf(res));
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(user.id);
  });

  it('sets HttpOnly, SameSite=Lax, Path=/ and no Secure in development', async () => {
    const { app } = build();
    const res = await request(app).post('/auth/signup').send({ email: 'a@b.co', password: PASSWORD });
    const c = (res.headers['set-cookie'] as unknown as string[])[0];
    expect(c).toMatch(/^aw_session=[A-Za-z0-9_-]{43};/);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Path=/');
    expect(c).toContain('Max-Age=2592000');
    expect(c).not.toContain('Secure');
  });

  it('uses the __Host- prefix with Secure and no Domain in production', async () => {
    const { app } = build({ env: { ...baseEnv, isProd: true } });
    const res = await request(app).post('/auth/signup').send({ email: 'a@b.co', password: PASSWORD });
    const c = (res.headers['set-cookie'] as unknown as string[])[0];
    expect(c).toMatch(/^__Host-aw_session=/);
    expect(c).toContain('Secure');
    expect(c).toContain('Path=/');
    expect(c).not.toMatch(/Domain=/i);
  });

  it('stores only the hash of the cookie token', async () => {
    const { app, store } = build();
    const res = await request(app).post('/auth/signup').send({ email: 'a@b.co', password: PASSWORD });
    const token = cookieOf(res).split('=')[1];
    expect([...store.sessions.keys()]).toEqual([hashToken(token)]);
  });

  it.each([
    ['weak common password', { email: 'a@b.co', password: 'password123' }, /too common/],
    ['short password', { email: 'a@b.co', password: 'short' }, /at least 8/],
    ['overlong password', { email: 'a@b.co', password: 'Zq9'.repeat(50) }, /at most 128/],
    ['bad email', { email: 'not-an-email', password: PASSWORD }, /valid email/],
    ['missing fields', {}, /Enter an email/],
  ])('rejects %s with 400', async (_n, body, msg) => {
    const { app, store } = build();
    const res = await request(app).post('/auth/signup').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.message).toMatch(msg);
    expect(store.users.size).toBe(0);
  });

  it('rejects a duplicate email with 409 and audits it', async () => {
    const { app, store } = build();
    await request(app).post('/auth/signup').send({ email: 'a@b.co', password: PASSWORD });
    const res = await request(app).post('/auth/signup').send({ email: 'A@B.co', password: PASSWORD });
    expect(res.status).toBe(409);
    expect(store.audit.map(a => `${a.eventType}:${a.metadata?.outcome}`)).toContain('auth.signup:email_taken');
  });

  it('rate-limits signups per IP', async () => {
    const { app } = build();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await request(app).post('/auth/signup').send({ email: 'bad', password: 'x' })).status;
    expect(last).toBe(429);
  });
});

describe('login', () => {
  async function withUser() {
    const clock = { now: 1_700_000_000_000 };
    const ctx = build({}, clock);
    await request(ctx.app).post('/auth/signup').send({ email: 'user@example.com', password: PASSWORD });
    return { ...ctx, clock };
  }

  it('logs in with the right password and issues a fresh session', async () => {
    const { app, store } = await withUser();
    const before = store.sessions.size;
    const res = await request(app).post('/auth/login').send({ email: 'USER@example.com', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(store.sessions.size).toBe(before + 1);
    expect((await request(app).get('/me').set('Cookie', cookieOf(res))).status).toBe(200);
  });

  it('gives the same status and message for a wrong password and for an unknown user', async () => {
    const { app } = await withUser();
    const wrong = await request(app).post('/auth/login').send({ email: 'user@example.com', password: 'wrong-password-1' });
    const unknown = await request(app).post('/auth/login').send({ email: 'ghost@example.com', password: 'wrong-password-1' });
    const malformed = await request(app).post('/auth/login').send({ nope: true });
    for (const r of [wrong, unknown, malformed]) {
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('UNAUTHENTICATED');
      expect(r.body.error.message).toBe(wrong.body.error.message);
      expect(r.headers['set-cookie']).toBeUndefined();
    }
  });

  it('treats a GitHub-only account (no password) like an unknown user', async () => {
    const { app, store } = await withUser();
    await store.upsertGithubUser({ githubId: '7', login: 'gh', name: null, avatarUrl: null });
    const res = await request(app).post('/auth/login').send({ email: 'gh@example.com', password: PASSWORD });
    expect(res.status).toBe(401);
  });

  it('locks an account after 5 failures (even for the right password), with Retry-After, then recovers', async () => {
    const { app, clock } = await withUser();
    for (let i = 0; i < 5; i++) {
      expect((await request(app).post('/auth/login').send({ email: 'user@example.com', password: 'bad-password-1' })).status).toBe(401);
    }
    const locked = await request(app).post('/auth/login').send({ email: 'user@example.com', password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('RATE_LIMITED');
    expect(locked.headers['retry-after']).toBe('60');
    expect(locked.headers['set-cookie']).toBeUndefined();
    clock.now += 61_000;
    expect((await request(app).post('/auth/login').send({ email: 'user@example.com', password: PASSWORD })).status).toBe(200);
  });

  it('locks unknown accounts the same way, so lockout does not reveal which emails exist', async () => {
    const { app } = await withUser();
    for (let i = 0; i < 5; i++) await request(app).post('/auth/login').send({ email: 'ghost@example.com', password: 'bad-password-1' });
    expect((await request(app).post('/auth/login').send({ email: 'ghost@example.com', password: 'bad-password-1' })).status).toBe(429);
  });

  it('a success clears the account counter', async () => {
    const { app } = await withUser();
    for (let i = 0; i < 4; i++) await request(app).post('/auth/login').send({ email: 'user@example.com', password: 'bad-password-1' });
    await request(app).post('/auth/login').send({ email: 'user@example.com', password: PASSWORD });
    for (let i = 0; i < 4; i++) {
      expect((await request(app).post('/auth/login').send({ email: 'user@example.com', password: 'bad-password-1' })).status).toBe(401);
    }
  });

  it('writes an audit event and a log line with a hashed IP and no secrets for success and failure', async () => {
    const { app, store, logLines } = await withUser();
    await request(app).post('/auth/login').send({ email: 'user@example.com', password: 'bad-password-1' });
    await request(app).post('/auth/login').send({ email: 'user@example.com', password: PASSWORD });
    const types = store.audit.map(a => a.eventType);
    expect(types).toEqual(expect.arrayContaining(['auth.signup', 'auth.login_failed', 'auth.login']));
    for (const a of store.audit) {
      expect(a.ipHash).toMatch(/^[0-9a-f]{16}$/);
      expect(JSON.stringify(a)).not.toMatch(/127\.0\.0\.1|::1|bad-password|correct horse|scrypt/);
    }
    const all = logLines.join('');
    expect(all).toContain('auth.login_failed');
    expect(all).not.toMatch(/bad-password|correct horse|scrypt\$|127\.0\.0\.1/);
  });

  it('does not fail the login when the audit store is down', async () => {
    const { app, store } = await withUser();
    store.failAudit = true;
    expect((await request(app).post('/auth/login').send({ email: 'user@example.com', password: PASSWORD })).status).toBe(200);
  });
});

describe('logout and revocation (S-4)', () => {
  it('deletes the server-side session: replaying the old cookie no longer works', async () => {
    const { app, store } = build();
    const signup = await request(app).post('/auth/signup').send({ email: 'a@b.co', password: PASSWORD });
    const cookie = cookieOf(signup);
    expect((await request(app).get('/me').set('Cookie', cookie)).status).toBe(200);
    const out = await request(app).post('/auth/logout').set('Cookie', cookie).set('Accept', 'application/json');
    expect(out.status).toBe(200);
    expect((out.headers['set-cookie'] as unknown as string[])[0]).toMatch(/Max-Age=0/);
    expect(store.sessions.size).toBe(0);
    expect((await request(app).get('/me').set('Cookie', cookie)).status).toBe(401);
  });

  it('redirects browsers to / after logout', async () => {
    const { app } = build();
    const res = await request(app).post('/auth/logout').set('Accept', 'text/html');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
  });

  it('deleteAllSessions on the store invalidates every cookie of that user', async () => {
    const { app, store } = build();
    const a = await request(app).post('/auth/signup').send({ email: 'a@b.co', password: PASSWORD });
    const b = await request(app).post('/auth/login').send({ email: 'a@b.co', password: PASSWORD });
    const userId = [...store.users.keys()][0];
    expect(await store.deleteAllSessions(userId)).toBe(2);
    expect((await request(app).get('/me').set('Cookie', cookieOf(a))).status).toBe(401);
    expect((await request(app).get('/me').set('Cookie', cookieOf(b))).status).toBe(401);
  });
});

describe('authenticate and requireUser', () => {
  it.each([
    ['no cookie', undefined],
    ['garbage', 'aw_session=not-a-token'],
    ['wrong length', `aw_session=${'a'.repeat(44)}`],
    ['unknown valid-looking token', `aw_session=${'A'.repeat(43)}`],
    ['broken percent encoding', 'aw_session=%E0%A4%A'],
    ['legacy signed cookie', 'aw_session=eyJ1aWQiOiJ4In0.abc'],
    ['empty value', 'aw_session='],
  ])('never throws on a bad cookie (%s): the request is simply anonymous (401 from requireUser)', async (_n, cookie) => {
    const { app } = build();
    const req = request(app).get('/me');
    const res = await (cookie ? req.set('Cookie', cookie) : req);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('turns a store outage into a 500, not a silent sign-out', async () => {
    const store = new FakeAuthStore();
    store.findSession = async () => {
      throw new Error('db down');
    };
    const { app } = build({ store });
    const res = await request(app)
      .get('/me')
      .set('Cookie', `aw_session=${'A'.repeat(43)}`);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('db down');
  });

  it('does not accept the production cookie name in development or vice versa', async () => {
    const { app } = build();
    const res = await request(app)
      .get('/me')
      .set('Cookie', `__Host-aw_session=${'A'.repeat(43)}`);
    expect(res.status).toBe(401);
  });
});

describe('safeNext', () => {
  it.each([
    ['/dashboard', '/dashboard'],
    ['/a?b=1#c', '/a?b=1#c'],
    ['//evil.com', '/'],
    ['/\\evil.com', '/'],
    ['https://evil.com', '/'],
    ['javascript:alert(1)', '/'],
    ['/ok\nSet-Cookie: x=y', '/'],
    ['', '/'],
    [undefined, '/'],
    [['/x'], '/'],
    ['/' + 'a'.repeat(600), '/'],
  ])('safeNext(%j) -> %s', (input, out) => {
    expect(safeNext(input)).toBe(out);
  });
});

describe('GitHub OAuth', () => {
  const env = {
    ...baseEnv,
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'csecret',
    ARCWISE_BASE_URL: 'https://app.example.com',
  } as AuthRouterDeps['env'];

  it('redirects home with not-configured when OAuth is not set up', async () => {
    const { app } = build();
    const res = await request(app).get('/auth/github');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/?auth=not-configured');
  });

  it('start: redirects to GitHub with state, the fixed callback URL and a signed HttpOnly state cookie', async () => {
    const { app } = build({ env });
    const res = await request(app).get('/auth/github').query({ next: '//evil.com' });
    const loc = new URL(res.headers.location);
    expect(loc.origin + loc.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(loc.searchParams.get('client_id')).toBe('cid');
    expect(loc.searchParams.get('redirect_uri')).toBe('https://app.example.com/auth/github/callback');
    expect(loc.searchParams.get('state')).toMatch(/^[0-9a-f]{32}$/);
    const c = (res.headers['set-cookie'] as unknown as string[])[0];
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Lax');
    expect(c).toContain('Max-Age=600');
  });

  it('in production without ARCWISE_BASE_URL it refuses to build a callback from the Host header', async () => {
    const { app } = build({ env: { ...env, isProd: true, ARCWISE_BASE_URL: undefined } });
    const res = await request(app).get('/auth/github').set('Host', 'evil.example');
    expect(res.headers.location).toBe('/?auth=not-configured');
  });

  const fakeFetch = (calls: string[]): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('access_token')) return new Response(JSON.stringify({ access_token: 'gho_secret' }));
      return new Response(
        JSON.stringify({ id: 42, login: 'octo', name: 'Octo', avatar_url: 'https://avatars.githubusercontent.com/u/42' }),
      );
    }) as typeof fetch;

  async function start(app: express.Express, next = '/dash') {
    const res = await request(app).get('/auth/github').query({ next });
    return { state: new URL(res.headers.location).searchParams.get('state') ?? '', cookie: cookieOf(res, 'aw_oauth_state') };
  }

  it('callback: valid state signs the user in, redirects to a safe next and hands the token only to the injected callback', async () => {
    const calls: string[] = [];
    const tokens: [string, string][] = [];
    const { app, store } = build({ env, fetch: fakeFetch(calls), onGithubToken: (u, t) => void tokens.push([u, t]) });
    const { state, cookie } = await start(app);
    const res = await request(app).get('/auth/github/callback').query({ code: 'abc', state }).set('Cookie', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dash');
    expect(calls).toEqual(['https://github.com/login/oauth/access_token', 'https://api.github.com/user']);
    const user = [...store.users.values()][0];
    expect(user.githubId).toBe('42');
    expect(tokens).toEqual([[user.id, 'gho_secret']]);
    expect(JSON.stringify([...store.users.values(), ...store.audit])).not.toContain('gho_secret');
    const sessionCookie = (res.headers['set-cookie'] as unknown as string[]).find(c => c.startsWith('aw_session='));
    expect(sessionCookie).toBeDefined();
    expect(store.audit.at(-1)).toMatchObject({ eventType: 'auth.login', userId: user.id });
  });

  it('callback: discards the GitHub token when no callback is injected', async () => {
    const { app, store } = build({ env, fetch: fakeFetch([]) });
    const { state, cookie } = await start(app);
    await request(app).get('/auth/github/callback').query({ code: 'abc', state }).set('Cookie', cookie);
    expect(JSON.stringify([...store.users.values()])).not.toContain('gho_');
  });

  it.each([
    ['wrong state', (s: string) => ({ code: 'abc', state: s.replace(/./, c => (c === 'a' ? 'b' : 'a')) })],
    ['missing state', () => ({ code: 'abc' })],
    ['missing code', (s: string) => ({ state: s })],
  ])('callback: %s fails without contacting GitHub or creating a session', async (_n, q) => {
    const calls: string[] = [];
    const { app, store } = build({ env, fetch: fakeFetch(calls) });
    const { state, cookie } = await start(app);
    const res = await request(app).get('/auth/github/callback').query(q(state)).set('Cookie', cookie);
    expect(res.headers.location).toBe('/?auth=failed');
    expect(calls).toHaveLength(0);
    expect(store.sessions.size).toBe(0);
  });

  it('callback: a missing or forged state cookie fails', async () => {
    const { app, store } = build({ env, fetch: fakeFetch([]) });
    const { state } = await start(app);
    expect((await request(app).get('/auth/github/callback').query({ code: 'abc', state })).headers.location).toBe('/?auth=failed');
    const forged = (await request(app).get('/auth/github/callback').query({ code: 'abc', state }).set('Cookie', 'aw_oauth_state=e30.AAAA'))
      .headers.location;
    expect(forged).toBe('/?auth=failed');
    expect(store.sessions.size).toBe(0);
  });

  it('callback: a GitHub failure redirects with auth=failed and audits it', async () => {
    const failing = (async () => new Response(JSON.stringify({ error: 'bad_verification_code' }))) as typeof fetch;
    const { app, store } = build({ env, fetch: failing });
    const { state, cookie } = await start(app);
    const res = await request(app).get('/auth/github/callback').query({ code: 'abc', state }).set('Cookie', cookie);
    expect(res.headers.location).toBe('/?auth=failed');
    expect(store.audit.at(-1)?.metadata?.outcome).toBe('oauth_error');
  });

  it('callback: the state cookie is single use (cleared on every callback)', async () => {
    const { app } = build({ env, fetch: fakeFetch([]) });
    const { state, cookie } = await start(app);
    const res = await request(app).get('/auth/github/callback').query({ code: 'abc', state }).set('Cookie', cookie);
    expect((res.headers['set-cookie'] as unknown as string[]).some(c => c.startsWith('aw_oauth_state=;') && c.includes('Max-Age=0'))).toBe(
      true,
    );
  });
});
