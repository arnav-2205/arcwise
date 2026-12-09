import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { AuthStore, UserRecord } from '../contracts/auth';
import { unauthenticated } from '../http/errors';
import { parseCookies, resolveSession, sessionCookieName } from './session';

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by authenticate() when the request carries a valid session. NOTE: replaces the legacy `User` typing of server/auth.ts. */
    user?: UserRecord;
    /** sha256 of the session token that authenticated this request (never the token itself). */
    sessionTokenHash?: string;
  }
}

export interface AuthenticateDeps {
  store: AuthStore;
  isProd: boolean;
  log?: Logger;
  now?: () => Date;
}

/**
 * Loads the user from the session cookie. A missing, malformed, unknown, expired or idle cookie simply leaves
 * `req.user` unset (never an error). A failure of the store itself is passed on as a 500: an outage must not look
 * like a successful sign-out.
 */
export function authenticate(deps: AuthenticateDeps): RequestHandler {
  const cookieName = sessionCookieName(deps.isProd);
  return async (req, _res, next) => {
    try {
      const token = parseCookies(req.headers.cookie)[cookieName];
      const resolved = await resolveSession(deps.store, token, deps.now?.() ?? new Date());
      if (resolved) {
        req.user = resolved.user;
        req.sessionTokenHash = resolved.tokenHash;
      }
      next();
    } catch (err) {
      deps.log?.error({ err }, 'session lookup failed');
      next(err);
    }
  };
}

/** 401 (through AppError) unless authenticate() found a user. */
export function requireUser(): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(unauthenticated());
    next();
  };
}

/** The shape returned to clients: never the password hash. */
export function publicUser(u: UserRecord): { id: string; email: string | null; name: string | null; avatarUrl: string | null } {
  return { id: u.id, email: u.email, name: u.name, avatarUrl: u.avatarUrl };
}
