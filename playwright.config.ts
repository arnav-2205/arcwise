/**
 * Browser end-to-end tests (tests/e2e). Starts the REAL server in embedded mode: PGlite in a fresh temp directory, the
 * in-process queue, no model (ANTHROPIC_API_KEY empty), on a free port picked at start-up.
 *
 *   npx playwright install chromium   # once per machine
 *   npm run test:e2e                  # production build + `npm start` (default)
 *   E2E_MODE=dev npm run test:e2e     # `npm run dev` (Next.js dev server)
 *   E2E_SKIP_BUILD=1 npm run test:e2e # reuse an existing .next build
 *
 * Why production mode is the default: in development the server's CSP has no 'unsafe-eval', which the Next.js dev
 * runtime needs, so the client never hydrates under `npm run dev` (bug recorded in docs/agent-notes/A8-qa.md). The
 * production build does not evaluate strings and works with the same CSP.
 *
 * The port, data dir and session secret are chosen once in the runner process and passed to workers through the
 * environment. The session secret is a random per-run TEST value, never a real one.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

if (!process.env.E2E_PORT) {
  process.env.E2E_PORT = execFileSync(process.execPath, [
    '-e',
    "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})",
  ])
    .toString()
    .trim();
}
process.env.E2E_DATA_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'arcwise-e2e-'));
process.env.E2E_SESSION_SECRET ??= randomBytes(32).toString('hex');
const port = Number(process.env.E2E_PORT);
const baseURL = `http://localhost:${port}`;
const dev = process.env.E2E_MODE === 'dev';
const command = dev ? 'npm run dev' : process.env.E2E_SKIP_BUILD ? 'npm start' : 'npm run build && npm start';

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.spec.ts',
  // One server, one database: run serially so the cancel test controls the queue.
  workers: 1,
  fullyParallel: false,
  // Next.js dev compiles each page on its first visit; the first navigation can take tens of seconds.
  timeout: dev ? 240_000 : 120_000,
  expect: { timeout: 30_000 },
  retries: process.env.CI ? 1 : 0,
  // Locally, traces and screenshots go to the temp dir so they never land in the working tree (format/lint/commits);
  // in CI they stay in ./test-results and ./playwright-report for the artifact upload.
  outputDir: process.env.CI ? 'test-results' : path.join(os.tmpdir(), 'arcwise-e2e-results'),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
  webServer: {
    command,
    url: `${baseURL}/health`,
    // A production build takes a few minutes on a cold cache.
    timeout: 600_000,
    reuseExistingServer: false,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      PORT: String(port),
      LOG_LEVEL: 'warn',
      ARCWISE_PGLITE_DIR: process.env.E2E_DATA_DIR,
      ARCWISE_SESSION_SECRET: process.env.E2E_SESSION_SECRET,
      // One job at a time, so analyses created in a burst stay queued long enough to be cancelled.
      WORKER_CONCURRENCY: '1',
      ANTHROPIC_API_KEY: '',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  },
});
