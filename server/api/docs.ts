/**
 * Serves the OpenAPI document and a Swagger UI page for it. Mounted once per API prefix (server/routes/index.ts):
 *   GET <base>/openapi.json   the document (server/api/openapi.ts)
 *   GET <base>/docs           Swagger UI (assets from swagger-ui-dist, served under <base>/docs/)
 * Public and read-only. The page loads only same-origin scripts, so it works under the app's CSP; "Try it out" sends
 * same-origin requests with the session cookie, so it passes the same-origin check like the UI does.
 */
import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { openApiDocument } from './openapi';

export function docsRouter(base: '/api' | '/api/v1'): Router {
  const r = Router();
  const specUrl = `${base}/openapi.json`;
  const options = {
    customSiteTitle: 'Arcwise API',
    swaggerUrl: specUrl,
    swaggerOptions: { validatorUrl: null, withCredentials: true, docExpansion: 'none', persistAuthorization: false },
  };
  // swagger-ui-express links its assets relatively ("./swagger-ui-bundle.js"); <base> makes that work at "<base>/docs"
  // with and without a trailing slash.
  const page = swaggerUi.generateHTML(undefined, options).replace('<head>', `<head>\n  <base href="${base}/docs/">`);

  r.get('/openapi.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.json(openApiDocument());
  });
  r.get('/docs', (_req, res) => {
    res.type('html').send(page);
  });
  // swagger-ui-init.js (with the spec URL) and the static swagger-ui-dist assets.
  r.use('/docs', ...swaggerUi.serveFiles(undefined, options));
  return r;
}
