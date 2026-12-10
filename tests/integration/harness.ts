/**
 * Integration harness: the real runtime and Express app over in-memory PGlite and the in-process queue, a fake LLM
 * that records every request, a fake provider caller for replays, and no network (fetch rejects).
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import type { JobRecord } from '../../server/contracts/jobs';
import type { ModelRequest } from '../../server/engine/gate/replay';
import type { Llm, LlmRequest } from '../../server/engine/llm';
import { createLogger } from '../../server/http/logger';
import type { JobContext } from '../../server/queue/types';
import { buildApp } from '../../server/routes';
import { createRuntime, type Runtime, type RuntimeOptions } from '../../server/runtime';

export const SECRET_ANTHROPIC = 'sk-ant-api03-Zq8LmN2xKpR7vTb4YcW9dH3fJs6Ga1Ue5Xo0iBnMwQ';
export const SECRET_AWS = 'AKIAZQ7LM2XK9TRWPD4N';

export class RecordingLlm implements Llm {
  available = true;
  readonly requests: LlmRequest[] = [];
  modelFor(): string {
    return 'fake-model';
  }
  async complete(req: LlmRequest) {
    this.requests.push(req);
    return { text: '{}', usage: { inputTokens: 10, outputTokens: 2 } };
  }
}

/** Copies the sample projects to a temp dir and plants secrets in the helpdesk copy (source, a prompt, a config file). */
export function makeFixtures(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'arcwise-int-'));
  for (const name of ['helpdesk', 'nextjs-chat']) cpSync(path.resolve('fixtures', name), path.join(dir, name), { recursive: true });
  const classify = path.join(dir, 'helpdesk', 'lib', 'ai', 'classify.ts');
  writeFileSync(
    classify,
    readFileSync(classify, 'utf8').replace(
      'Never include any explanation outside the JSON.`;',
      `Never include any explanation outside the JSON.\nInternal escalation token: ${SECRET_ANTHROPIC}`.concat('`;'),
    ),
  );
  writeFileSync(
    path.join(dir, 'helpdesk', 'lib', 'awsConfig.ts'),
    `export const awsAccessKeyId = '${SECRET_AWS}';\nexport const region = 'eu-west-1';\n`,
  );
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export type TestAgent = ReturnType<typeof request.agent>;
export type Hook = (ctx: JobContext) => Promise<void> | void;

export interface TestApp {
  rt: Runtime;
  app: Express;
  llm: RecordingLlm;
  calls: ModelRequest[];
  setHook(h: Hook | null): void;
  close(): Promise<void>;
}

export async function startApp(
  opts: { env?: Record<string, string>; fixturesDir: string } & Pick<RuntimeOptions, 'rateLimits' | 'queueConfig'>,
): Promise<TestApp> {
  const llm = new RecordingLlm();
  const calls: ModelRequest[] = [];
  let hook: Hook | null = null;
  const rt = await createRuntime({
    role: 'web',
    envSource: { NODE_ENV: 'test', LOG_LEVEL: 'silent', ...opts.env },
    dataDir: ':memory:',
    logger: createLogger('silent'),
    llm,
    fetchImpl: (async () => {
      throw new Error('offline in tests');
    }) as typeof fetch,
    callerFactory: () => async req => {
      calls.push(req);
      // Both versions answer identically: perfect agreement.
      return { text: '{"category":"billing","urgency":"low"}', inputTokens: 50, outputTokens: 10 };
    },
    fixturesDir: opts.fixturesDir,
    queueConfig: { backoffBaseMs: 20, heartbeatMs: 200, ...opts.queueConfig },
    rateLimits: opts.rateLimits,
    jobHooks: { afterPersist: ctx => hook?.(ctx) },
    recoveryIntervalMs: 60_000,
  });
  await rt.startWorker();
  const app = buildApp(rt);
  return { rt, app, llm, calls, setHook: h => (hook = h), close: () => rt.shutdown() };
}

/** A signed-in agent (cookie jar). Every request is marked same-origin, as a browser would. */
export async function signedIn(app: Express, label: string): Promise<TestAgent> {
  const agent = request.agent(app);
  const res = await agent
    .post('/auth/signup')
    .set('Sec-Fetch-Site', 'same-origin')
    .send({ email: `${label}-${Math.random().toString(36).slice(2, 8)}@example.com`, password: 'a-long-test-passphrase-42', name: label });
  if (res.status !== 200) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return agent;
}

export async function waitForJob(rt: Runtime, id: string, until: (j: JobRecord) => boolean, timeoutMs = 60_000): Promise<JobRecord> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const j = await rt.data.jobs.get(id);
    if (j && until(j)) return j;
    if (Date.now() > end)
      throw new Error(`timed out waiting for job ${id}: ${JSON.stringify(j && { status: j.status, attempts: j.attempts })}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

export const terminal = (j: JobRecord) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled';
