/**
 * The Express application (without Next.js, so tests can drive it with supertest).
 * Order: request id + logger -> security headers -> no CORS -> same-origin check on every state-changing request
 * (including /auth) -> session -> routes -> standard error shape.
 */
import express, { type Express } from 'express';
import '../http/types';
import { docsRouter } from '../api/docs';
import { authenticate } from '../authn';
import { errorHandler, notFoundHandler } from '../http/errors';
import { requireSameOrigin } from '../http/csrf';
import { requestId } from '../http/requestId';
import { noCors, securityHeaders } from '../http/securityHeaders';
import type { Runtime } from '../runtime';
import { apiRouter } from './api';
import { authRoutes } from './auth';
import { opsRoutes } from './ops';

function baseHost(url: string | undefined): string[] {
  if (!url) return [];
  try {
    return [new URL(url).host];
  } catch {
    return [];
  }
}

export interface AppOptions {
  /** Called after the API routes and before the 404 handler (index.ts hands remaining requests to Next.js). */
  fallthrough?: (app: Express) => void;
}

export function buildApp(rt: Runtime, opts: AppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  // Number of trusted reverse proxies (req.ip and secure cookies depend on it). 0 = do not trust X-Forwarded-*.
  app.set('trust proxy', rt.env.TRUST_PROXY);
  app.use(requestId());
  app.use((req, _res, next) => {
    req.log = rt.log.child({ requestId: req.id });
    next();
  });
  app.use(securityHeaders({ isProd: rt.env.isProd }));
  app.use(noCors());
  app.use(requireSameOrigin({ allowedHosts: baseHost(rt.env.ARCWISE_BASE_URL) }));
  app.use(opsRoutes(rt));
  app.use(authenticate({ store: rt.data.auth, isProd: rt.env.isProd, log: rt.log }));
  app.use('/auth', authRoutes(rt));
  // OpenAPI document + Swagger UI (public, read-only): /api/v1/openapi.json, /api/openapi.json, /api/v1/docs, /api/docs.
  app.use('/api/v1', docsRouter('/api/v1'));
  app.use('/api', docsRouter('/api'));
  const ops = opsRoutes(rt);
  const api = apiRouter(rt);
  app.use(['/api/v1', '/api'], ops, api);
  // Unknown /api and /auth paths are JSON 404s, never the Next.js page.
  app.use(['/api', '/auth'], notFoundHandler());
  opts.fallthrough?.(app);
  app.use(notFoundHandler());
  app.use(errorHandler(rt.log));
  return app;
}
