/**
 * Repro for a bug found by the Playwright suite (docs/agent-notes/A8-qa.md): under `npm run dev` the browser reports
 *   "Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval'
 *    is not an allowed source of script"
 * and the client never hydrates (the sign-in form never renders). The Next.js development runtime evaluates strings;
 * the production build does not, which is why tests/e2e runs against `npm run build && npm start` by default.
 *
 * The production policy is correct and must stay without 'unsafe-eval' (asserted below). The development policy is the
 * bug; one fix is adding 'unsafe-eval' to script-src only when !isProd. Flip `it.fails` to `it` once fixed.
 */
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { securityHeaders } from '../../../server/http/securityHeaders';

const cspOf = async (isProd: boolean): Promise<string> => {
  const app = express();
  app.use(securityHeaders({ isProd }));
  app.get('/', (_req, res) => res.send('ok'));
  return String((await request(app).get('/')).headers['content-security-policy']);
};

describe('CSP script-src per environment', () => {
  it('production never allows eval', async () => {
    expect(await cspOf(true)).not.toMatch(/'unsafe-eval'/);
  });

  it.fails('BUG: development allows what the Next.js dev runtime needs (eval), so `npm run dev` hydrates', async () => {
    const scriptSrc = /script-src ([^;]*)/.exec(await cspOf(false))?.[1] ?? '';
    expect(scriptSrc).toContain("'unsafe-eval'");
  });
});
