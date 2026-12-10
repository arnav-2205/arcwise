/**
 * /auth: the DB-backed auth router from server/authn, plus two integration pieces it does not own:
 *  - rehash on login: after a successful password login, a hash below the current scrypt cost is upgraded;
 *  - guest access (POST /auth/guest), only when ARCWISE_GUEST=1 (off by default, refused in production by loadEnv).
 */
import { randomBytes } from 'node:crypto';
import express, { Router, type RequestHandler } from 'express';
import { createAuthRouter, hashPassword, issueSession, needsRehash, safeNext } from '../authn';
import { setSessionCookie } from '../authn/session';
import { createRateLimiters } from '../http/rateLimit';
import type { Runtime } from '../runtime';

function rehashOnLogin(rt: Runtime): RequestHandler {
  return (req, res, next) => {
    const body: unknown = req.body;
    const email = typeof body === 'object' && body && 'email' in body && typeof body.email === 'string' ? body.email : null;
    const password = typeof body === 'object' && body && 'password' in body && typeof body.password === 'string' ? body.password : null;
    if (email && password) {
      res.once('finish', () => {
        if (res.statusCode !== 200) return;
        void (async () => {
          const user = await rt.data.auth.findUserByEmail(email.trim().toLowerCase());
          if (!user?.passwordHash || !needsRehash(user.passwordHash)) return;
          await rt.data.auth.updatePasswordHash(user.id, await hashPassword(password));
          rt.log.info({ userId: user.id }, 'password hash upgraded to the current cost');
        })().catch(err => rt.log.warn({ err }, 'password rehash failed'));
      });
    }
    next();
  };
}

export function authRoutes(rt: Runtime): Router {
  const r = Router();
  const { auth: authLimiter } = createRateLimiters(rt.rateLimits);
  // Per-IP limit on every state-changing /auth request (the router adds per-account lockout on login).
  r.use((req, res, next) => (req.method === 'POST' ? authLimiter(req, res, next) : next()));
  r.use(express.json({ limit: '10kb' }));
  r.post('/login', rehashOnLogin(rt));

  // Guest access: a private, random identity per browser. Analyses stay visible only to that guest.
  r.post('/guest', async (req, res) => {
    if (!rt.env.ARCWISE_GUEST) {
      res.status(404).end();
      return;
    }
    const tag = randomBytes(8).toString('hex');
    const user = await rt.data.auth.upsertGithubUser({
      githubId: `guest:${tag}`,
      login: `guest-${tag.slice(0, 6)}`,
      name: 'Guest',
      avatarUrl: null,
    });
    const { token } = await issueSession(rt.data.auth, user.id, req.get('user-agent') ?? null);
    setSessionCookie(res, rt.env.isProd, token);
    res.redirect(303, safeNext(req.query.next));
  });

  r.use(
    createAuthRouter({
      store: rt.data.auth,
      env: rt.env,
      log: rt.log,
      limiter: rt.attemptLimiter,
      fetch: rt.fetchImpl,
      // GitHub tokens are kept in memory only (no token column in the AuthStore contract).
      onGithubToken: (userId, token) => rt.githubTokens.set(userId, token),
    }),
  );
  return r;
}
