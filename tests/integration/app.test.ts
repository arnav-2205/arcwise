/**
 * End-to-end integration over the real composition root: Express app + authn + DB (in-memory PGlite) + in-process
 * queue + analysis pipeline on a fixture repository. No network, no real model.
 */
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Analysis } from '../../lib/types';
import { dependencyEdges, findings, llmCallSites, prompts, sourceFiles } from '../../server/db/schema';
import {
  SECRET_ANTHROPIC,
  SECRET_AWS,
  makeFixtures,
  signedIn,
  startApp,
  terminal,
  waitForJob,
  type TestAgent,
  type TestApp,
} from './harness';

const SAME = { 'Sec-Fetch-Site': 'same-origin' } as const;

let fx: ReturnType<typeof makeFixtures>;
let t: TestApp;
let alice: TestAgent;
let bob: TestAgent;
let doneId: string; // a completed helpdesk analysis owned by alice
let aliceId: string;

async function create(agent: TestAgent, body: object, headers: Record<string, string> = {}) {
  return agent
    .post('/api/analyses')
    .set(SAME)
    .set(headers)
    .send({ fixture: 'helpdesk', ...body });
}

beforeAll(async () => {
  fx = makeFixtures();
  t = await startApp({ fixturesDir: fx.dir, rateLimits: { analysisCreate: { limit: 100 } } });
  alice = await signedIn(t.app, 'alice');
  bob = await signedIn(t.app, 'bob');
  aliceId = (await alice.get('/api/me')).body.user.id as string;
  const res = await create(alice, {});
  expect(res.status).toBe(202);
  doneId = res.body.id;
  const job = await waitForJob(t.rt, doneId, terminal);
  expect(job.status).toBe('completed');
}, 120_000);

afterAll(async () => {
  await t?.close();
  fx?.cleanup();
});

describe('auth', () => {
  it('signs up, sets the session cookie, and /me returns the user with a login', async () => {
    const agent = request.agent(t.app);
    const res = await agent
      .post('/auth/signup')
      .set(SAME)
      .send({ email: 'carol@example.com', password: 'a-long-test-passphrase-42', name: 'Carol' });
    expect(res.status).toBe(200);
    expect(String(res.headers['set-cookie'])).toMatch(/aw_session=[^;]+;.*HttpOnly/i);
    const me = await agent.get('/api/me');
    expect(me.body.user).toMatchObject({ name: 'Carol', email: 'carol@example.com', login: 'Carol' });
    expect(me.body.user.passwordHash).toBeUndefined();
  });

  it('logs in with the password and gets a working session', async () => {
    const agent = request.agent(t.app);
    const res = await agent.post('/auth/login').set(SAME).send({ email: 'carol@example.com', password: 'a-long-test-passphrase-42' });
    expect(res.status).toBe(200);
    expect((await agent.get('/api/analyses')).status).toBe(200);
  });

  it('answers 401 with the standard error shape without a session', async () => {
    const res = await request(t.app).get('/api/analyses');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(typeof res.body.error.message).toBe('string');
    expect(typeof res.body.error.requestId).toBe('string');
  });

  it('refuses cross-site requests on /auth (login CSRF)', async () => {
    const res = await request(t.app)
      .post('/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: 'carol@example.com', password: 'a-long-test-passphrase-42' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    const sfs = await request(t.app)
      .post('/auth/signup')
      .set('Sec-Fetch-Site', 'cross-site')
      .send({ email: 'x@example.com', password: 'a-long-test-passphrase-42' });
    expect(sfs.status).toBe(403);
  });

  it('refuses cross-site requests on a state-changing API route, and a cookie-bearing request without origin headers', async () => {
    const cross = await alice.post('/api/analyses').set('Origin', 'https://evil.example').send({ fixture: 'helpdesk' });
    expect(cross.status).toBe(403);
    const bare = await alice.delete(`/api/analyses/${doneId}`);
    expect(bare.status).toBe(403);
    expect((await alice.get(`/api/analyses/${doneId}`)).status).toBe(200);
  });

  it('has no guest route unless ARCWISE_GUEST=1', async () => {
    expect((await request(t.app).post('/auth/guest').set(SAME)).status).toBe(404);
  });
});

describe('analysis of a fixture repository', () => {
  it('persists files, edges, findings and call sites, and serves the legacy document', async () => {
    const db = t.rt.data.handle.db;
    const count = async (table: typeof sourceFiles | typeof dependencyEdges | typeof findings | typeof llmCallSites) =>
      (await db.select({ id: table.id }).from(table).where(eq(table.analysisId, doneId))).length;
    expect(await count(sourceFiles)).toBeGreaterThan(10);
    expect(await count(dependencyEdges)).toBeGreaterThan(5);
    expect(await count(findings)).toBeGreaterThan(0);
    expect(await count(llmCallSites)).toBeGreaterThan(3);

    const res = await alice.get(`/api/analyses/${doneId}`);
    expect(res.status).toBe(200);
    const a = res.body as Analysis;
    expect(a.status).toBe('done');
    expect(a.graph?.nodes.length).toBeGreaterThan(10);
    expect(a.graph?.edges.length).toBeGreaterThan(5);
    expect(a.callSites.length).toBeGreaterThan(3);
    expect(a.callSites.every(s => typeof s.id === 'string' && s.id.includes('#'))).toBe(true);
    expect(a.callSites.every(s => ['verified', 'unverified', 'unknown'].includes(s.priceStatus ?? ''))).toBe(true);
    expect(a.stages.every(s => s.status === 'done' || s.status === 'skipped')).toBe(true);

    const list = await alice.get('/api/analyses');
    expect(Array.isArray(list.body)).toBe(true);
    expect(list.body.some((x: { id: string; status: string }) => x.id === doneId && x.status === 'done')).toBe(true);
  });

  it('streams SSE: the snapshot first, then updates until the job finishes (legacy and v1 shapes)', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    t.setHook(() => gate);
    const res0 = await create(alice, {});
    const id = res0.body.id as string;
    await waitForJob(t.rt, id, j => j.status === 'running' && j.stages.every(s => s.status !== 'running' && s.status !== 'pending'));
    setTimeout(() => release(), 400);
    const [legacy, v1] = await Promise.all([
      alice
        .get(`/api/analyses/${id}/events`)
        .buffer(true)
        .parse((res, cb) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => cb(null, body));
        }),
      alice
        .get(`/api/v1/analyses/${id}/events`)
        .buffer(true)
        .parse((res, cb) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => cb(null, body));
        }),
    ]);
    t.setHook(null);
    expect(legacy.headers['content-type']).toMatch(/text\/event-stream/);
    const frames = String(legacy.body)
      .split('\n\n')
      .map(f => /^(?:id: \d+\n)?data: (.*)$/s.exec(f)?.[1])
      .filter((x): x is string => !!x)
      .map(x => JSON.parse(x) as { status: string; stages: unknown[]; recStatus: unknown[] });
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames[0].status).toBe('running');
    expect(Array.isArray(frames[0].recStatus)).toBe(true);
    expect(frames.at(-1)?.status).toBe('done');
    const named = String(v1.body);
    expect(named).toMatch(/event: progress\ndata: \{.*"status":"running"/);
    expect(named).toMatch(/event: progress\ndata: \{.*"status":"completed"/);
    expect(named).toMatch(/event: done/);
  });

  it('gives user B a 404 for every read and write on user A’s analysis', async () => {
    const a = (await alice.get(`/api/analyses/${doneId}`)).body as Analysis;
    const fid = a.findings[0].id;
    const checks = await Promise.all([
      bob.get(`/api/analyses/${doneId}`),
      bob.get(`/api/v1/analyses/${doneId}`),
      bob.get(`/api/analyses/${doneId}/events`),
      bob.get(`/api/analyses/${doneId}/source`).query({ path: 'lib/ticketService.ts' }),
      bob.post(`/api/analyses/${doneId}/cancel`).set(SAME),
      bob.patch(`/api/analyses/${doneId}/findings/${fid}`).set(SAME).send({ status: 'accepted' }),
      bob.patch(`/api/analyses/${doneId}/callsites`).set(SAME).send({ siteId: a.callSites[0].id, callsPerMonth: 5 }),
      bob.delete(`/api/analyses/${doneId}`).set(SAME),
    ]);
    for (const r of checks) {
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('NOT_FOUND');
    }
    expect((await alice.get(`/api/analyses/${doneId}`)).status).toBe(200);
    const list = await bob.get('/api/analyses');
    expect(list.body.some((x: { id: string }) => x.id === doneId)).toBe(false);
  });

  it('lets the owner record finding feedback and set call volume', async () => {
    const a = (await alice.get(`/api/analyses/${doneId}`)).body as Analysis;
    const fb = await alice.patch(`/api/analyses/${doneId}/findings/${a.findings[0].id}`).set(SAME).send({ status: 'false_positive' });
    expect(fb.status).toBe(200);
    expect(fb.body.feedback[a.findings[0].id]).toBe('false_positive');
    const site = a.callSites[0];
    const vol = await alice.patch(`/api/analyses/${doneId}/callsites`).set(SAME).send({ siteId: site.id, callsPerMonth: 123_456 });
    expect(vol.status).toBe(200);
    const after = (vol.body as Analysis).callSites.find(s => s.id === site.id);
    expect(after?.callsPerMonth).toBe(123_456);
    expect(after?.callsSource).toBe('user');
  });

  it('cancels a running analysis', async () => {
    t.setHook(
      ctx =>
        new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
        }),
    );
    const id = (await create(alice, {})).body.id as string;
    await waitForJob(t.rt, id, j => j.status === 'running');
    const res = await alice.post(`/api/analyses/${id}/cancel`).set(SAME);
    expect(res.status).toBe(200);
    expect(res.body.cancelRequested).toBe(true);
    const job = await waitForJob(t.rt, id, terminal);
    t.setHook(null);
    expect(job.status).toBe('cancelled');
    const doc = (await alice.get(`/api/analyses/${id}`)).body as Analysis;
    expect(doc.status).toBe('failed');
    expect(doc.error).toMatch(/cancelled/);
  });

  it('is idempotent on Idempotency-Key', async () => {
    const key = `test-key-${Date.now()}`;
    const first = await create(alice, {}, { 'Idempotency-Key': key });
    const second = await create(alice, {}, { 'Idempotency-Key': key });
    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ id: first.body.id, created: false });
    await waitForJob(t.rt, first.body.id, terminal);
  });

  it('validates the request body (exactly one of repoUrl or fixture)', async () => {
    const res = await alice.post('/api/analyses').set(SAME).send({ fixture: 'helpdesk', repoUrl: 'https://github.com/a/b' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('re-saves cleanly when a job is retried after persisting (no duplicate rows)', async () => {
    let failed = false;
    t.setHook(ctx => {
      if (ctx.attempt === 1 && !failed) {
        failed = true;
        throw new Error('transient failure after persist');
      }
    });
    const id = (await create(alice, {})).body.id as string;
    const job = await waitForJob(t.rt, id, terminal);
    t.setHook(null);
    expect(failed).toBe(true);
    expect(job.status).toBe('completed');
    expect(job.attempts).toBe(2);
    const db = t.rt.data.handle.db;
    const n = async (aid: string) => ({
      files: (await db.select({ id: sourceFiles.id }).from(sourceFiles).where(eq(sourceFiles.analysisId, aid))).length,
      edges: (await db.select({ id: dependencyEdges.id }).from(dependencyEdges).where(eq(dependencyEdges.analysisId, aid))).length,
      findings: (await db.select({ id: findings.id }).from(findings).where(eq(findings.analysisId, aid))).length,
      sites: (await db.select({ id: llmCallSites.id }).from(llmCallSites).where(eq(llmCallSites.analysisId, aid))).length,
    });
    expect(await n(id)).toEqual(await n(doneId));
  });
});

describe('secrets never leave the repository unredacted', () => {
  it('redacts secrets in stored source, stored prompts, the document and every model request', async () => {
    t.llm.requests.length = 0;
    const res = await create(alice, { consentSendToLlm: true });
    const id = res.body.id as string;
    const job = await waitForJob(t.rt, id, terminal);
    expect(job.status).toBe('completed');
    // consent given and a model configured: the fake model was actually called
    expect(t.llm.requests.length).toBeGreaterThan(0);
    for (const r of t.llm.requests) {
      const all = `${r.system}\n${r.cachedContext ?? ''}\n${r.user}`;
      expect(all).not.toContain(SECRET_ANTHROPIC);
      expect(all).not.toContain(SECRET_AWS);
    }
    const cfg = await alice.get(`/api/analyses/${id}/source`).query({ path: 'lib/awsConfig.ts' });
    expect(cfg.status).toBe(200);
    expect(cfg.body.text).toContain('awsAccessKeyId');
    expect(cfg.body.text).not.toContain(SECRET_AWS);
    const cls = await alice.get(`/api/analyses/${id}/source`).query({ path: 'lib/ai/classify.ts' });
    expect(cls.body.text).toContain('Internal escalation token');
    expect(cls.body.text).not.toContain(SECRET_ANTHROPIC);
    const stored = await t.rt.data.handle.db.select({ text: prompts.textRedacted }).from(prompts).where(eq(prompts.analysisId, id));
    expect(stored.some(p => p.text.includes('Internal escalation token'))).toBe(true);
    for (const p of stored) expect(p.text).not.toContain(SECRET_ANTHROPIC);
    const doc = JSON.stringify((await alice.get(`/api/analyses/${id}`)).body);
    expect(doc).not.toContain(SECRET_ANTHROPIC);
    expect(doc).not.toContain(SECRET_AWS);
  });

  it('sends nothing to the model without the user’s consent', async () => {
    t.llm.requests.length = 0;
    const id = (await create(alice, {})).body.id as string;
    await waitForJob(t.rt, id, terminal);
    expect(t.llm.requests).toHaveLength(0);
  });
});

describe('quality gate', () => {
  it('reports inconclusive (never validated) for perfect agreement on fewer inputs than the minimum sample', async () => {
    const a = (await alice.get(`/api/analyses/${doneId}`)).body as Analysis;
    const rec = a.recommendations.find(r => {
      const s = a.callSites.find(x => x.id === r.siteId);
      return r.replayable && s && /^OpenAI/.test(s.provider) && !/embed/i.test(s.api);
    });
    expect(rec).toBeDefined();
    const est = await alice.post(`/api/analyses/${doneId}/recommendations/${rec!.id}/estimate`).set(SAME).send({ n: 100 });
    expect(est.status).toBe(200);
    expect(est.body.n).toBe(100);
    const inputs = Array.from({ length: 100 }, (_, i) => JSON.stringify({ input: `My invoice #${i} was charged twice` })).join('\n');
    t.calls.length = 0;
    const start = await alice
      .post(`/api/analyses/${doneId}/recommendations/${rec!.id}/validate`)
      .set(SAME)
      .send({ inputs, key: 'sk-test-user-key-123', confirmedCostUsd: est.body.costUsd });
    expect(start.status).toBe(202);
    const expId = start.body.experimentId as string;
    const end = Date.now() + 60_000;
    let exp = await t.rt.data.experiments.get(aliceId, expId);
    while (exp && (exp.status === 'queued' || exp.status === 'running') && Date.now() < end) {
      await new Promise(r => setTimeout(r, 50));
      exp = await t.rt.data.experiments.get(aliceId, expId);
    }
    expect(exp?.status).toBe('completed');
    expect(exp?.decision).toBe('inconclusive');
    expect(exp?.decision).not.toBe('validated');
    expect(exp?.nUsable).toBe(100);
    expect(exp!.minN).toBeGreaterThan(100);
    expect(t.calls.length).toBeGreaterThanOrEqual(200);
    const after = (await alice.get(`/api/analyses/${doneId}`)).body as Analysis;
    expect(after.recommendations.find(r => r.id === rec!.id)?.status).toBe('inconclusive');
    const report = after.validations.find(v => v.id === expId);
    expect(report?.passed).toBe(false);
    // The share link returns the report without source code.
    const shared = await request(t.app).get(`/api/reports/${expId}`);
    expect(shared.status).toBe(200);
    expect(shared.body.report.id).toBe(expId);
  });
});

describe('pagination', () => {
  it('pages analyses with an opaque cursor (v1 object, legacy header)', async () => {
    const dave = await signedIn(t.app, 'dave');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await create(dave, { fixture: 'nextjs-chat' })).body.id);
    for (const id of ids) await waitForJob(t.rt, id, terminal);
    const p1 = await dave.get('/api/v1/analyses').query({ limit: 2 });
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(2);
    expect(typeof p1.body.nextCursor).toBe('string');
    const p2 = await dave.get('/api/v1/analyses').query({ limit: 2, cursor: p1.body.nextCursor });
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    const seen = [...p1.body.items, ...p2.body.items].map((x: { id: string }) => x.id).sort();
    expect(seen).toEqual([...ids].sort());
    const legacy = await dave.get('/api/analyses').query({ limit: 2 });
    expect(legacy.body).toHaveLength(2);
    expect(legacy.headers['x-next-cursor']).toBe(p1.body.nextCursor);
  });
});

describe('operations', () => {
  it('serves /health, /ready and /metrics', async () => {
    const h = await request(t.app).get('/health');
    expect(h.status).toBe(200);
    expect(h.body.status).toBe('ok');
    const r = await request(t.app).get('/ready');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ready', checks: { database: 'ok', redis: 'not-configured' } });
    expect((await request(t.app).get('/api/ready')).status).toBe(200);
    const m = await request(t.app).get('/metrics');
    expect(m.status).toBe(200);
    expect(m.text).toMatch(/arcwise_jobs\{status="completed"\} \d+/);
  });

  it('sets security headers and a request id, and answers unknown API paths with JSON 404', async () => {
    const res = await request(t.app).get('/api/nope');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect([401, 404]).toContain(res.status);
    expect(res.body.error).toBeDefined();
  });
});

describe('limits and rate limiting', () => {
  let small: TestApp;
  beforeAll(async () => {
    small = await startApp({
      fixturesDir: fx.dir,
      env: { ARCWISE_MAX_FILES: '3' },
      rateLimits: { analysisCreate: { limit: 2 }, auth: { limit: 3 } },
    });
  }, 60_000);
  afterAll(async () => {
    await small?.close();
  });

  it('fails a job that exceeds a repository limit without retrying it', async () => {
    const eve = await signedIn(small.app, 'eve');
    const id = (await create(eve, {})).body.id as string;
    const job = await waitForJob(small.rt, id, terminal);
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(1);
    expect(job.errorCode).toBe('LIMIT_EXCEEDED');
    expect(job.errorMessage).toMatch(/current limit/);
    const doc = (await eve.get(`/api/analyses/${id}`)).body as Analysis;
    expect(doc.status).toBe('failed');
    expect(doc.error).toMatch(/current limit/);
  });

  it('answers 429 with Retry-After once the create limit is spent', async () => {
    const fay = await signedIn(small.app, 'fay');
    expect((await create(fay, {})).status).toBe(202);
    expect((await create(fay, {})).status).toBe(202);
    const third = await create(fay, {});
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rate-limits /auth per IP', async () => {
    // eve and fay signups used 2 of 3 /auth requests from this IP
    const res = await request(small.app)
      .post('/auth/login')
      .set(SAME)
      .send({ email: 'nobody@example.com', password: 'a-long-test-passphrase-42' });
    const again = await request(small.app)
      .post('/auth/login')
      .set(SAME)
      .send({ email: 'nobody@example.com', password: 'a-long-test-passphrase-42' });
    expect([res.status, again.status]).toContain(429);
  });
});

describe('malformed pagination cursor', () => {
  it('answers 400 with the standard error shape, not 500', async () => {
    const res = await alice.get('/api/v1/analyses').query({ cursor: 'not-a-real-cursor' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.requestId).toBeTruthy();
  });
});
