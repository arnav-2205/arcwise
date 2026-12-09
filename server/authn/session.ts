/**
 * Server-side, revocable sessions (audit S-4).
 *
 * The browser holds an opaque random token (32 bytes, base64url) in an HttpOnly cookie. Only sha256(token) is stored,
 * so a database leak does not yield usable sessions. Lifetimes: absolute 30 days (expiresAt), sliding idle timeout of
 * 14 days measured from lastSeenAt, with the lastSeenAt write throttled to once a minute.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { AuthStore, SessionRecord, UserRecord } from '../contracts/auth';

export const SESSION_ABSOLUTE_MS = 30 * 24 * 3_600_000;
export const SESSION_IDLE_MS = 14 * 24 * 3_600_000;
export const TOUCH_INTERVAL_MS = 60_000;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes in base64url, no padding

export const newToken = (): string => randomBytes(32).toString('base64url');
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
export const isWellFormedToken = (value: string): boolean => TOKEN_RE.test(value);

/** `__Host-` cookies must be Secure, Path=/ and carry no Domain: the browser then refuses any subdomain override. */
export function sessionCookieName(isProd: boolean): string {
  return isProd ? '__Host-aw_session' : 'aw_session';
}

export interface CookieOptions {
  isProd: boolean;
  maxAgeSec: number;
}

export function serializeCookie(name: string, value: string, o: CookieOptions): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${o.maxAgeSec}${o.isProd ? '; Secure' : ''}`;
}

export function setSessionCookie(res: Response, isProd: boolean, token: string): void {
  res.append('Set-Cookie', serializeCookie(sessionCookieName(isProd), token, { isProd, maxAgeSec: SESSION_ABSOLUTE_MS / 1000 }));
}

export function clearSessionCookie(res: Response, isProd: boolean): void {
  res.append('Set-Cookie', serializeCookie(sessionCookieName(isProd), '', { isProd, maxAgeSec: 0 }));
}

/** Minimal Cookie header parser. Malformed pairs and invalid percent-encoding are ignored, never thrown. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (!name) continue;
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch {
      continue; // invalid percent-encoding: treat the cookie as absent
    }
    if (!(name in out)) out[name] = value;
  }
  return out;
}

export interface IssuedSession {
  token: string;
  session: SessionRecord;
}

export async function issueSession(
  store: AuthStore,
  userId: string,
  userAgent: string | null,
  now: Date = new Date(),
): Promise<IssuedSession> {
  const token = newToken();
  const session = await store.createSession({
    tokenHash: hashToken(token),
    userId,
    expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
    userAgent: userAgent ? userAgent.slice(0, 300) : null,
  });
  return { token, session };
}

export interface ResolvedSession {
  user: UserRecord;
  session: SessionRecord;
  tokenHash: string;
}

/**
 * Looks a cookie value up. Returns null for anything unusable (malformed, unknown, expired, idle). Expired and idle
 * sessions are deleted so they cannot linger. Store failures propagate: an outage is not the same as "not signed in".
 */
export async function resolveSession(store: AuthStore, token: string | undefined, now: Date = new Date()): Promise<ResolvedSession | null> {
  if (!token || !isWellFormedToken(token)) return null;
  const tokenHash = hashToken(token);
  const found = await store.findSession(tokenHash);
  if (!found) return null;
  const { session, user } = found;
  const t = now.getTime();
  if (session.expiresAt.getTime() <= t || t - session.lastSeenAt.getTime() >= SESSION_IDLE_MS) {
    await store.deleteSession(tokenHash);
    return null;
  }
  if (t - session.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
    await store.touchSession(tokenHash, now);
    return { user, session: { ...session, lastSeenAt: now }, tokenHash };
  }
  return { user, session, tokenHash };
}

/** Server-side logout: deleting the row is what actually revokes the session. */
export async function endSession(store: AuthStore, token: string | undefined): Promise<void> {
  if (!token || !isWellFormedToken(token)) return;
  await store.deleteSession(hashToken(token));
}

export { type AuthStore };
