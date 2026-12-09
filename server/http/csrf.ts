/**
 * Same-origin enforcement for state-changing requests (audit S-5). Apply to ALL routes, including /auth.
 *
 * Session cookies are SameSite=Lax, which already blocks cross-site POSTs in current browsers; this is the second layer
 * (older browsers, same-site-but-different-origin attackers such as a sibling subdomain, and login CSRF).
 *
 * Decision order for POST/PUT/PATCH/DELETE (GET, HEAD, OPTIONS are never state-changing here and pass):
 *  1. `Sec-Fetch-Site: cross-site` or `same-site` -> reject. The header is set by the browser and cannot be forged by page
 *     script. `same-site` (e.g. evil.example.com -> app.example.com) is rejected because sibling subdomains are not trusted.
 *  2. `Origin` present -> its host must equal the request Host (or an explicitly allowed host). `Origin: null` is rejected.
 *  3. else `Referer` present -> same host rule.
 *  4. else (neither header):
 *       - `Sec-Fetch-Site: same-origin | none` -> allow (the browser vouched for it);
 *       - otherwise allow ONLY when the request carries no session cookie. A browser always sends Origin on cross-origin
 *         writes, so a header-less request is a non-browser client (curl, server-to-server) and has no ambient credentials to
 *         abuse. A header-less request that DOES present a session cookie could be a browser with a stripped Referer policy
 *         being driven by another site, so it is refused.
 * The Host header is compared as sent (host:port). Behind a proxy that rewrites Host, list the public host in `allowedHosts`.
 */
import type { RequestHandler } from 'express';
import { forbidden } from './errors';

export interface SameOriginOptions {
  /** Extra hosts (host or host:port) accepted besides the request Host, e.g. the host of ARCWISE_BASE_URL. */
  allowedHosts?: string[];
  /** Cookie names that count as a session for rule 4. */
  sessionCookieNames?: string[];
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const REFUSED = 'Cross-site request refused.';

function hostOf(value: string): string | null {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.host.toLowerCase();
  } catch {
    return null; // "null", garbage, or a relative value: not a usable origin
  }
}

export function requireSameOrigin(opts: SameOriginOptions = {}): RequestHandler {
  const extra = new Set((opts.allowedHosts ?? []).map(h => h.toLowerCase()));
  const sessionNames = opts.sessionCookieNames ?? ['aw_session', '__Host-aw_session'];
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const host = req.get('host')?.toLowerCase();
    const accepted = (h: string | null): boolean => h !== null && (h === host || extra.has(h));

    const sfs = req.get('sec-fetch-site');
    if (sfs === 'cross-site' || sfs === 'same-site') return next(forbidden(REFUSED));

    const origin = req.get('origin');
    if (origin !== undefined) return accepted(hostOf(origin)) ? next() : next(forbidden(REFUSED));

    const referer = req.get('referer');
    if (referer !== undefined) return accepted(hostOf(referer)) ? next() : next(forbidden(REFUSED));

    if (sfs === 'same-origin' || sfs === 'none') return next();

    const cookieHeader = req.headers.cookie ?? '';
    const hasSession = sessionNames.some(n => new RegExp(`(^|;\\s*)${n.replace(/[-.]/g, '\\$&')}=`).test(cookieHeader));
    return hasSession ? next(forbidden(REFUSED)) : next();
  };
}
