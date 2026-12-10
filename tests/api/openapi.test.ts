/**
 * The OpenAPI document against the real app (tests/integration/harness.ts: real runtime, PGlite, in-process queue):
 *  - structurally valid OpenAPI 3.1 (no OAS validator is installed: required structure is asserted, every component and
 *    response schema is compiled as JSON Schema with ajv, and every $ref is resolved);
 *  - route parity both ways, by walking the router stack of the real Express app;
 *  - every documented operation is reachable over HTTP and its documented auth requirement holds;
 *  - real responses (success and error) validate against the documented schemas;
 *  - the docs endpoints serve, and the document carries no secrets.
 * ajv (v6) is present as a dependency of eslint; it is not a declared dependency of this package.
 */
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AnalysisProviderKeyBody,
  CallSiteVolumeEditBody,
  FindingParams,
  ListAnalysesPageQuery,
  ReplayEstimateBody,
  ReportParams,
  SourceQuery,
} from '../../server/api/schemas';
import { MOUNTS, OPERATIONS, openApiDocument, toOpenApiPath } from '../../server/api/openapi';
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
} from '../integration/harness';

const SAME = { 'Sec-Fetch-Site': 'same-origin' } as const;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

type Json = Record<string, unknown>;
interface OperationObj {
  operationId: string;
  security?: Record<string, string[]>[];
  parameters?: { name: string; in: string; required?: boolean; schema?: Json }[];
  requestBody?: { content: Record<string, { schema: Json }> };
  responses: Record<string, { description: string; content?: Record<string, { schema: Json }>; headers?: Json }>;
}
type Doc = {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Partial<Record<(typeof METHODS)[number], OperationObj>>>;
  components: { schemas: Record<string, Json>; securitySchemes: Record<string, Json> };
};

let fx: ReturnType<typeof makeFixtures>;
let t: TestApp;
let alice: TestAgent;
let doc: Doc;
let doneId: string;
let secondId: string;

beforeAll(async () => {
  fx = makeFixtures();
  t = await startApp({
    fixturesDir: fx.dir,
    rateLimits: { general: { limit: 10_000 }, auth: { limit: 1_000 }, analysisCreate: { limit: 100 } },
  });
  alice = await signedIn(t.app, 'alice');
  const a = await alice.post('/api/v1/analyses').set(SAME).send({ fixture: 'helpdesk' });
  const b = await alice.post('/api/v1/analyses').set(SAME).send({ fixture: 'nextjs-chat' });
  expect([a.status, b.status]).toEqual([202, 202]);
  doneId = a.body.id;
  secondId = b.body.id;
  expect((await waitForJob(t.rt, doneId, terminal)).status).toBe('completed');
  await waitForJob(t.rt, secondId, terminal);
  const res = await request(t.app).get('/api/v1/openapi.json');
  expect(res.status).toBe(200);
  doc = res.body as Doc;
}, 180_000);

afterAll(async () => {
  await t?.close();
  fx?.cleanup();
});

/* ------------------------------------------------------------------ helpers */

function operations(d: Doc): { method: (typeof METHODS)[number]; path: string; op: OperationObj }[] {
  return Object.entries(d.paths).flatMap(([path, item]) =>
    METHODS.filter(m => item[m]).map(method => ({ method, path, op: item[method] as OperationObj })),
  );
}

/** Every $ref in the document, as strings. */
function refs(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach(x => refs(x, out));
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      if (k === '$ref' && typeof x === 'string') out.push(x);
      else refs(x, out);
    }
  return out;
}

function resolvePointer(d: unknown, ref: string): unknown {
  return ref
    .replace(/^#\//, '')
    .split('/')
    .reduce<unknown>(
      (node, key) => (node && typeof node === 'object' ? (node as Json)[key.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined),
      d,
    );
}

/** ajv over the document's schemas: component $refs resolve through a registered "spec.json". */
function makeAjv(d: Doc) {
  const ajv = new Ajv({ allErrors: true, unknownFormats: 'ignore', schemaId: 'auto' });
  const rewrite = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(rewrite)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === '$ref' && typeof x === 'string' ? `spec.json${x}` : rewrite(x)]))
        : v;
  ajv.addSchema({ $id: 'spec.json', components: rewrite(d.components) as Json });
  return { ajv, compile: (schema: Json) => ajv.compile(rewrite(schema) as Json) };
}

function responseSchema(path: string, method: string, status: number): Json {
  const op = doc.paths[path]?.[method as 'get'];
  const schema = op?.responses[String(status)]?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`no JSON schema documented for ${method.toUpperCase()} ${path} ${status}`);
  return schema;
}

function expectConforms(path: string, method: string, res: { status: number; body: unknown }) {
  const validate = makeAjv(doc).compile(responseSchema(path, method, res.status));
  const ok = validate(res.body);
  expect(ok ? null : { path, method, status: res.status, errors: validate.errors }).toBeNull();
}

/** Walks the Express router stack and returns "METHOD /full/path" for every mounted route. */
function mountedRoutes(app: Express): Set<string> {
  interface Layer {
    route?: { path: string | string[]; methods: Record<string, boolean> };
    handle?: { stack?: Layer[] };
    /** router@2: true for a layer mounted at "/" (matches everything). */
    slash?: boolean;
    /** router@2: the mount path(s) as given to use(). */
    rawPath?: string | string[];
  }
  const out = new Set<string>();
  const walk = (stack: Layer[], prefixes: string[]) => {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const prefix of prefixes)
          for (const p of paths)
            for (const [m, on] of Object.entries(layer.route.methods)) if (on && m !== '_all') out.add(`${m.toUpperCase()} ${prefix}${p}`);
        continue;
      }
      const sub = layer.handle?.stack;
      if (!Array.isArray(sub)) continue;
      const raw = layer.slash ? [''] : Array.isArray(layer.rawPath) ? layer.rawPath : [layer.rawPath];
      if (raw.some(r => typeof r !== 'string' || /[:*(]/.test(r))) throw new Error(`Unsupported mount path ${String(layer.rawPath)}`);
      const at = (raw as string[]).map(r => r.replace(/\/$/, ''));
      walk(
        sub,
        prefixes.flatMap(p => at.map(c => p + c)),
      );
    }
  };
  const root = (app as unknown as { router: { stack: Layer[] } }).router;
  walk(root.stack, ['']);
  expect(out.size).toBeGreaterThan(30);
  return out;
}

const documented = (): Set<string> =>
  new Set(operations(doc).map(({ method, path }) => `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`));

/** Fills path parameters with harmless values that do not belong to anyone. */
function concrete(path: string): string {
  return path.replace(/\{([^}]+)\}/g, (_m, name: string) => (name === 'id' || name === 'rid' ? randomUUID() : 'x'));
}

/* ------------------------------------------------------------------ structure */

describe('OpenAPI document structure', () => {
  it('is an OpenAPI 3.1 document with info, paths, components and unique operation ids', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.title).toBe('Arcwise API');
    expect(typeof doc.info.version).toBe('string');
    expect(Object.keys(doc.paths).length).toBeGreaterThan(30);
    const ids = operations(doc).map(o => o.op.operationId);
    expect(ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_]+$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(['metricsBearer', 'sessionCookie']);
  });

  it('declares every path template parameter exactly once, as a required path parameter', () => {
    for (const { path, method, op } of operations(doc)) {
      const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map(m => m[1]).sort();
      const declared = (op.parameters ?? []).filter(p => p.in === 'path');
      expect({ path, method, names: declared.map(p => p.name).sort() }).toEqual({ path, method, names: inPath });
      expect(declared.every(p => p.required === true)).toBe(true);
      for (const p of op.parameters ?? []) expect(['path', 'query', 'header', 'cookie']).toContain(p.in);
    }
  });

  it('gives every operation responses keyed by HTTP status, each with a description; security names known schemes', () => {
    for (const { path, method, op } of operations(doc)) {
      const statuses = Object.keys(op.responses);
      expect(statuses.length, `${method} ${path}`).toBeGreaterThan(0);
      for (const s of statuses) {
        expect(s, `${method} ${path}`).toMatch(/^[1-5]\d\d$/);
        expect(op.responses[s].description.length).toBeGreaterThan(0);
      }
      expect(statuses, `${method} ${path} documents 500`).toContain('500');
      for (const req of op.security ?? []) for (const name of Object.keys(req)) expect(doc.components.securitySchemes[name]).toBeDefined();
    }
  });

  it('resolves every $ref, and every schema compiles as JSON Schema', () => {
    for (const ref of refs(doc)) expect(resolvePointer(doc, ref), ref).toBeDefined();
    const { compile } = makeAjv(doc);
    let compiled = 0;
    for (const { op } of operations(doc)) {
      for (const r of Object.values(op.responses))
        for (const media of Object.values(r.content ?? {})) {
          compile(media.schema);
          compiled++;
        }
      for (const media of Object.values(op.requestBody?.content ?? {})) compile(media.schema);
      for (const p of op.parameters ?? []) if (p.schema) compile(p.schema);
    }
    expect(compiled).toBeGreaterThan(100);
  });

  it('uses the standard error shape for every 4xx/5xx JSON response', () => {
    for (const { path, method, op } of operations(doc))
      for (const [status, r] of Object.entries(op.responses)) {
        const schema = r.content?.['application/json']?.schema;
        if (Number(status) >= 400 && schema && !path.endsWith('/ready'))
          expect({ path, method, status, schema }).toEqual({ path, method, status, schema: { $ref: '#/components/schemas/Error' } });
      }
  });

  it('describes the pagination contract and the SSE endpoints as text/event-stream', () => {
    const legacy = doc.paths['/api/analyses'].get as OperationObj;
    expect(legacy.responses['200'].headers).toHaveProperty('X-Next-Cursor');
    expect(legacy.responses['200'].content?.['application/json'].schema).toMatchObject({ type: 'array' });
    const v1 = doc.paths['/api/v1/analyses'].get as OperationObj;
    expect(v1.responses['200'].content?.['application/json'].schema).toMatchObject({ required: ['items', 'nextCursor'] });
    for (const p of ['/api/analyses/{id}/events', '/api/v1/analyses/{id}/events'])
      expect(Object.keys(doc.paths[p].get?.responses['200'].content ?? {})).toEqual(['text/event-stream']);
  });
});

/* ------------------------------------------------------------------ parity with the real app */

describe('route parity with the real Express app', () => {
  it('documents every mounted route, and every documented route is mounted', () => {
    const mounted = mountedRoutes(t.app);
    const docd = documented();
    expect([...mounted].filter(r => !docd.has(r)).sort()).toEqual([]);
    expect([...docd].filter(r => !mounted.has(r)).sort()).toEqual([]);
    expect(mounted.size).toBe(docd.size);
  });

  it('the OPERATIONS list expands to exactly the document paths', () => {
    const expanded = new Set(
      OPERATIONS.flatMap(op => MOUNTS[op.router].map(m => `${op.method.toUpperCase()} ${m}${toOpenApiPath(op.path)}`)),
    );
    const fromDoc = new Set(operations(doc).map(o => `${o.method.toUpperCase()} ${o.path}`));
    expect([...expanded].sort()).toEqual([...fromDoc].sort());
  });

  it('serves the same document as openApiDocument() at both prefixes', async () => {
    const legacy = await request(t.app).get('/api/openapi.json');
    expect(legacy.status).toBe(200);
    expect(legacy.headers['content-type']).toMatch(/application\/json/);
    expect(legacy.body).toEqual(doc);
    expect(JSON.parse(JSON.stringify(openApiDocument()))).toEqual(doc);
  });

  it('every documented operation is reachable (never the "No route" 404) and the auth requirement holds', async () => {
    const probeUser = await signedIn(t.app, 'probe');
    // Logout last: it ends the probe session.
    const ops = operations(doc).sort((a, b) => Number(a.path === '/auth/logout') - Number(b.path === '/auth/logout'));
    const problems: string[] = [];
    for (const { method, path, op } of ops) {
      const url = concrete(path);
      const send = (agent: TestAgent | ReturnType<typeof request>) => {
        const r = agent[method](url).set(SAME).set('Accept', 'application/json');
        return method === 'get' || method === 'delete' ? r : r.send({});
      };
      const signedInRes = await send(probeUser);
      const msg = (signedInRes.body as { error?: { message?: string } })?.error?.message ?? '';
      if (/^No route for/.test(msg)) problems.push(`${method.toUpperCase()} ${path}: not routed (${msg})`);
      if (signedInRes.status === 401 && !Object.hasOwn(op.responses, '401'))
        problems.push(`${method.toUpperCase()} ${path}: 401 not documented`);

      const anon = await send(request(t.app));
      const needsSession = (op.security ?? []).some(s => 'sessionCookie' in s);
      if (needsSession && anon.status !== 401)
        problems.push(`${method.toUpperCase()} ${path}: documented as signed-in, anonymous got ${anon.status}`);
      if (!needsSession && anon.status === 401 && !Object.hasOwn(op.responses, '401'))
        problems.push(`${method.toUpperCase()} ${path}: documented as public, anonymous got 401`);
      if (!Object.hasOwn(op.responses, String(signedInRes.status)))
        problems.push(`${method.toUpperCase()} ${path}: status ${signedInRes.status} is not documented`);
    }
    expect(problems).toEqual([]);
  }, 60_000);
});

/* ------------------------------------------------------------------ live responses match the documented schemas */

describe('real responses conform to the documented schemas', () => {
  it('ops, account and configuration endpoints', async () => {
    for (const p of ['/health', '/ready', '/api/v1/health', '/api/ready']) expectConforms(p, 'get', await request(t.app).get(p));
    expectConforms('/api/me', 'get', await alice.get('/api/me'));
    expectConforms('/api/me', 'get', await request(t.app).get('/api/me'));
    expectConforms('/api/v1/config', 'get', await alice.get('/api/v1/config'));
    expectConforms('/api/v1/settings', 'get', await alice.get('/api/v1/settings'));
    expectConforms('/api/v1/settings', 'put', await alice.put('/api/v1/settings').set(SAME).send({ currency: 'USD' }));
    expectConforms('/api/v1/pricing', 'get', await alice.get('/api/v1/pricing'));
    expectConforms('/api/v1/repos', 'get', await alice.get('/api/v1/repos'));
    const metrics = await request(t.app).get('/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.headers['content-type']).toMatch(/^text\/plain/);
  });

  it('analysis list (both shapes, cursor + X-Next-Cursor), document, readers and edits', async () => {
    const legacy = await alice.get('/api/analyses').query({ limit: 1 });
    expectConforms('/api/analyses', 'get', legacy);
    expect(legacy.body).toHaveLength(1);
    const cursor = legacy.headers['x-next-cursor'];
    expect(typeof cursor).toBe('string');
    const page2 = await alice.get('/api/analyses').query({ limit: 1, cursor });
    expect(page2.body).toHaveLength(1);
    expect(page2.headers['x-next-cursor']).toBeUndefined();

    const v1 = await alice.get('/api/v1/analyses').query({ limit: 1 });
    expectConforms('/api/v1/analyses', 'get', v1);
    expect(typeof v1.body.nextCursor).toBe('string');
    expect(v1.headers['x-next-cursor']).toBeUndefined();

    const one = await alice.get(`/api/v1/analyses/${doneId}`);
    expectConforms('/api/v1/analyses/{id}', 'get', one);
    for (const sub of ['files', 'edges', 'graph', 'keys'])
      expectConforms(`/api/v1/analyses/{id}/${sub}`, 'get', await alice.get(`/api/v1/analyses/${doneId}/${sub}`));
    const file = (await alice.get(`/api/v1/analyses/${doneId}/files`).query({ limit: 1 })).body.items[0].path as string;
    expectConforms('/api/v1/analyses/{id}/source', 'get', await alice.get(`/api/v1/analyses/${doneId}/source`).query({ path: file }));
    expectConforms('/api/v1/analyses/{id}/cancel', 'post', await alice.post(`/api/v1/analyses/${doneId}/cancel`).set(SAME));

    const site = one.body.callSites[0] as { id: string } | undefined;
    expect(site).toBeDefined();
    const edit = await alice.patch(`/api/v1/analyses/${doneId}/callsites`).set(SAME).send({ siteId: site?.id, callsPerMonth: 1234 });
    expectConforms('/api/v1/analyses/{id}/callsites', 'patch', edit);

    const rec = one.body.recommendations[0] as { id: string } | undefined;
    if (rec) {
      const est = await alice.post(`/api/v1/analyses/${doneId}/recommendations/${rec.id}/estimate`).set(SAME).send({});
      expectConforms('/api/v1/analyses/{id}/recommendations/{rid}/estimate', 'post', est);
    }
    const finding = one.body.findings[0] as { id: string } | undefined;
    if (finding) {
      const fb = await alice
        .patch(`/api/v1/analyses/${doneId}/findings/${encodeURIComponent(finding.id)}`)
        .set(SAME)
        .send({ status: 'accepted' });
      if (fb.status === 200) expectConforms('/api/v1/analyses/{id}/findings/{fid}', 'patch', fb);
    }

    const created = await alice
      .post('/api/v1/analyses')
      .set(SAME)
      .set('Idempotency-Key', 'openapi-test-0001')
      .send({ fixture: 'helpdesk' });
    expectConforms('/api/v1/analyses', 'post', created);
    const replay = await alice.post('/api/v1/analyses').set(SAME).set('Idempotency-Key', 'openapi-test-0001').send({ fixture: 'helpdesk' });
    expect(replay.status).toBe(200);
    expectConforms('/api/v1/analyses', 'post', replay);
    await waitForJob(t.rt, created.body.id, terminal);
    expectConforms('/api/v1/analyses/{id}', 'delete', await alice.delete(`/api/v1/analyses/${created.body.id}`).set(SAME));
  }, 120_000);

  it('auth success and error bodies', async () => {
    const agent = request.agent(t.app);
    const email = `doc-${randomUUID().slice(0, 8)}@example.com`;
    const su = await agent.post('/auth/signup').set(SAME).send({ email, password: 'a-long-test-passphrase-42' });
    expectConforms('/auth/signup', 'post', su);
    expectConforms(
      '/auth/signup',
      'post',
      await agent.post('/auth/signup').set(SAME).send({ email, password: 'a-long-test-passphrase-42' }),
    ); // 409
    expectConforms('/auth/login', 'post', await agent.post('/auth/login').set(SAME).send({ email, password: 'a-long-test-passphrase-42' }));
    expectConforms('/auth/login', 'post', await agent.post('/auth/login').set(SAME).send({ email, password: 'wrong-wrong-wrong' })); // 401
    expectConforms('/auth/logout', 'post', await agent.post('/auth/logout').set(SAME).set('Accept', 'application/json'));
  });

  it('error bodies: 400 with details, 401, 403 cross-site, 404 for another user, 409 not finished', async () => {
    const bad = await alice.get('/api/v1/analyses').query({ limit: 1000 });
    expect(bad.status).toBe(400);
    expectConforms('/api/v1/analyses', 'get', bad);
    expect(bad.body.error.details[0].path).toBe('limit');
    expectConforms('/api/v1/analyses', 'get', await request(t.app).get('/api/v1/analyses'));
    const cross = await alice.post('/api/v1/analyses').set('Sec-Fetch-Site', 'cross-site').send({ fixture: 'helpdesk' });
    expect(cross.status).toBe(403);
    expectConforms('/api/v1/analyses', 'post', cross);
    const bob = await signedIn(t.app, 'bob');
    const foreign = await bob.get(`/api/v1/analyses/${doneId}`);
    expect(foreign.status).toBe(404);
    expectConforms('/api/v1/analyses/{id}', 'get', foreign);
    const invalidJson = await alice.put('/api/v1/settings').set(SAME).set('Content-Type', 'application/json').send('{"currency":');
    expect(invalidJson.status).toBe(400);
    expectConforms('/api/v1/settings', 'put', invalidJson);

    // Hold the job before it completes, so the cost edit meets an unfinished analysis.
    let release = () => {};
    const gate = new Promise<void>(r => (release = r));
    t.setHook(() => gate);
    try {
      const pending = await alice.post('/api/v1/analyses').set(SAME).send({ fixture: 'helpdesk' });
      const conflict = await alice.patch(`/api/v1/analyses/${pending.body.id}/callsites`).set(SAME).send({ siteId: 'x', callsPerMonth: 1 });
      expect(conflict.status).toBe(409);
      expectConforms('/api/v1/analyses/{id}/callsites', 'patch', conflict);
      release();
      await waitForJob(t.rt, pending.body.id, terminal);
    } finally {
      release();
      t.setHook(null);
    }
  });
});

/* ------------------------------------------------------------------ mirrored schemas enforce the same limits as the routes */

describe('schemas mirrored from route-local definitions match the live validation', () => {
  it('rejects and accepts at the same boundaries as the routes', async () => {
    const id = randomUUID();
    const cases: { schema: { safeParse(v: unknown): { success: boolean } }; bad: unknown; req: () => Promise<{ status: number }> }[] = [
      { schema: ListAnalysesPageQuery, bad: { limit: '101' }, req: () => alice.get('/api/v1/analyses').query({ limit: 101 }) },
      { schema: SourceQuery, bad: { path: '' }, req: () => alice.get(`/api/v1/analyses/${id}/source`).query({ path: '' }) },
      {
        schema: FindingParams,
        bad: { id, fid: 'f'.repeat(201) },
        req: () =>
          alice
            .patch(`/api/v1/analyses/${id}/findings/${'f'.repeat(201)}`)
            .set(SAME)
            .send({ status: null }),
      },
      { schema: ReportParams, bad: { vid: 'v'.repeat(65) }, req: () => request(t.app).get(`/api/v1/reports/${'v'.repeat(65)}`) },
      {
        schema: CallSiteVolumeEditBody,
        bad: { siteId: '', callsPerMonth: 1 },
        req: () => alice.patch(`/api/v1/analyses/${id}/callsites`).set(SAME).send({ siteId: '', callsPerMonth: 1 }),
      },
      {
        schema: AnalysisProviderKeyBody,
        bad: { provider: 'x', key: null },
        req: () => alice.put(`/api/v1/analyses/${id}/keys`).set(SAME).send({ provider: 'x', key: null }),
      },
      {
        schema: ReplayEstimateBody,
        bad: { n: 1001 },
        req: () => alice.post(`/api/v1/analyses/${id}/recommendations/${randomUUID()}/estimate`).set(SAME).send({ n: 1001 }),
      },
    ];
    for (const c of cases) {
      expect(c.schema.safeParse(c.bad).success).toBe(false);
      expect((await c.req()).status).toBe(400);
    }
    // And the boundary values pass validation on both sides (the route then answers 404: the ids are not the caller's).
    expect(ListAnalysesPageQuery.safeParse({ limit: '100' }).success).toBe(true);
    expect((await alice.get('/api/v1/analyses').query({ limit: 100 })).status).toBe(200);
    expect(AnalysisProviderKeyBody.safeParse({ provider: 'openai', key: null }).success).toBe(true);
    expect((await alice.put(`/api/v1/analyses/${id}/keys`).set(SAME).send({ provider: 'openai', key: null })).status).toBe(404);
    expect(ReplayEstimateBody.safeParse({ n: 1000 }).success).toBe(true);
    expect((await alice.post(`/api/v1/analyses/${id}/recommendations/${randomUUID()}/estimate`).set(SAME).send({ n: 1000 })).status).toBe(
      404,
    );
  });
});

/* ------------------------------------------------------------------ docs page and secrets */

describe('docs endpoints', () => {
  it('serves Swagger UI at /api/docs and /api/v1/docs (with and without the trailing slash) and its assets', async () => {
    for (const base of ['/api', '/api/v1']) {
      for (const p of [`${base}/docs`, `${base}/docs/`]) {
        const page = await request(t.app).get(p);
        expect(page.status).toBe(200);
        expect(page.headers['content-type']).toMatch(/text\/html/);
        expect(page.text).toContain(`<base href="${base}/docs/">`);
        expect(page.text).toContain('swagger-ui-bundle.js');
      }
      const init = await request(t.app).get(`${base}/docs/swagger-ui-init.js`);
      expect(init.status).toBe(200);
      expect(init.text).toContain(`"swaggerUrl": "${base}/openapi.json"`);
      const bundle = await request(t.app).get(`${base}/docs/swagger-ui-bundle.js`);
      expect(bundle.status).toBe(200);
      expect(bundle.headers['content-type']).toMatch(/javascript/);
      const json = await request(t.app).get(`${base}/openapi.json`);
      expect(() => JSON.parse(json.text)).not.toThrow();
    }
    // The page is public and keeps the app's security headers.
    const page = await request(t.app).get('/api/docs');
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
  });
});

describe('no secrets in the document', () => {
  it('contains no keys, tokens, environment values or local paths', () => {
    const text = JSON.stringify(doc);
    for (const s of [SECRET_ANTHROPIC, SECRET_AWS, fx.dir, process.cwd()]) expect(text).not.toContain(s);
    for (const v of [t.rt.env.ARCWISE_SESSION_SECRET, t.rt.env.GITHUB_CLIENT_SECRET, t.rt.flags.metricsToken])
      if (typeof v === 'string' && v.length >= 8) expect(text).not.toContain(v);
    expect(text).not.toMatch(/sk-(ant-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY/);
    expect(text).not.toMatch(/[A-Za-z]:\\\\|\/home\/|\/Users\//);
  });
});
