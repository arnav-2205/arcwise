/**
 * Security response headers (audit S-7) and the "same-origin only" CORS stance.
 *
 * CSP notes
 *  - `script-src 'self' 'unsafe-inline'`: Next.js injects inline bootstrap/hydration scripts and the static landing pages
 *    under public/ ship inline scripts too. Without 'unsafe-inline' the app would not render. This weakens CSP's XSS
 *    protection for script injection. FOLLOW-UP: move to per-request nonces (Next.js supports a nonce via middleware) and
 *    rewrite the landing pages' inline scripts into files, then drop 'unsafe-inline'.
 *  - `style-src ... 'unsafe-inline'`: React/Next inject style attributes and <style> tags; Google Fonts CSS is allowed.
 *  - `frame-src 'self'` / `frame-ancestors 'self'`: the homepage embeds a same-origin iframe (the "world"); no other site
 *    may frame Arcwise (clickjacking). `object-src 'none'`, `base-uri 'self'`, `form-action 'self'` close the usual
 *    injection follow-ups.
 *  - HSTS is sent only in production: on http://localhost it would be ignored at best and sticky at worst.
 */
import { Router } from 'express';
import type { RequestHandler } from 'express';
import helmet from 'helmet';
import { forbidden } from './errors';

export interface HeaderEnv {
  isProd: boolean;
}

export const CSP_DIRECTIVES: Readonly<Record<string, string[]>> = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", "'unsafe-inline'"],
  styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
  imgSrc: ["'self'", 'data:', 'https://avatars.githubusercontent.com'],
  connectSrc: ["'self'"],
  frameSrc: ["'self'"],
  frameAncestors: ["'self'"],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
};

export function securityHeaders(env: HeaderEnv): RequestHandler {
  const router = Router();
  router.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        // The Next.js development runtime needs eval for hot reload; production never gets it.
        directives: { ...CSP_DIRECTIVES, ...(env.isProd ? {} : { scriptSrc: [...(CSP_DIRECTIVES.scriptSrc ?? []), "'unsafe-eval'"] }) },
      },
      strictTransportSecurity: env.isProd ? { maxAge: 15_552_000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      crossOriginOpenerPolicy: { policy: 'same-origin' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
      // X-Content-Type-Options: nosniff, X-Frame-Options: SAMEORIGIN and removal of X-Powered-By are helmet defaults.
    }),
  );
  router.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  return router;
}

/**
 * The API is same-origin only. This middleware never emits Access-Control-* headers and refuses CORS preflights
 * (an OPTIONS request carrying Access-Control-Request-Method) so a browser on another origin gets no permission to send
 * credentialed, non-simple requests. Simple cross-origin requests are handled by requireSameOrigin (csrf.ts).
 */
export function noCors(): RequestHandler {
  return (req, res, next) => {
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined) {
      return next(forbidden('Cross-origin requests are not allowed.'));
    }
    // Defence in depth: nothing downstream (a stray cors() middleware) may leak permissive CORS headers.
    const setHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: number | string | readonly string[]) =>
      name.toLowerCase().startsWith('access-control-') ? res : setHeader(name, value)) as typeof res.setHeader;
    next();
  };
}
