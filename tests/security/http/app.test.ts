/**
 * HTTP-layer security checks against the COMPLETE app (buildApp over the real runtime, in-memory PGlite), covering what
 * the unit tests in tests/security/hardening exercise only on isolated routers or middleware:
 * session fixation, logout revocation through the real stack, /source path traversal, body limits and malformed JSON,
 * the SSE connection cap on the real events route, security headers on every response type, and secrets never echoed
 * in error bodies.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
} from '../../integration/harness';

const SAME = { 'Sec-Fetch-Site': 'same-origin' } as const;
const PASSWORD = 'a-long-test-passphrase-42';

let fx: ReturnType<typeof makeFixtures>;
let t: TestApp;
let alice: TestAgent;
let doneId: string;

const cookieOf = (res: request.Response): string => {
  const raw = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find(c => /aw_session=/.test(c));
  return raw ? raw.split(';')[0] : '';
};

beforeAll(async () => {
  fx = makeFixtures();
  t = await startApp({ fixturesDir: fx.dir, rateLimits: { analysisCreate: { limit: 100 }, auth: { limit: 1000 } } });
  alice = await signedIn(t.app, 'alice');
  const res = await alice.post('/api/analyses').set(SAME).send({ fixture: 'helpdesk' });
  expect(res.status).toBe(202);
  doneId = res.body.id;
  expect((await waitForJob(t.rt, doneId, terminal)).status).toBe('completed');
}, 120_000);

afterAll(async () => {
  await t?.close();
  fx?.cleanup();
});

describe('sessions through the full stack', () => {
  it('logout revokes the session server-side: replaying the old cookie is 401', async () => {
    const email = `logout-${Date.now()}@example.com`;
    const signup = await request(t.app).post('/auth/signup').set(SAME).send({ email, password: PASSWORD });
    expect(signup.status).toBe(200);
    const cookie = cookieOf(signup);
    expect(cookie).toMatch(/^aw_session=.+/);
    expect((await request(t.app).get('/api/me').set('Cookie', cookie)).body.user?.email).toBe(email);

    const out = await request(t.app).post('/auth/logout').set(SAME).set('Cookie', cookie).set('Accept', 'application/json');
    expect(out.status).toBe(200);
    // The browser copy is cleared...
    expect(String(out.headers['set-cookie'])).toMatch(/aw_session=;|aw_session=.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
    // ...and a stolen copy no longer works.
    const replay = await request(t.app).get('/api/analyses').set('Cookie', cookie);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('session fixation: a cookie planted before login is never adopted; login issues a fresh token', async () => {
    const email = `fixation-${Date.now()}@example.com`;
    expect((await request(t.app).post('/auth/signup').set(SAME).send({ email, password: PASSWORD })).status).toBe(200);
    const planted = 'aw_session=' + 'A'.repeat(43);
    const login = await request(t.app).post('/auth/login').set(SAME).set('Cookie', planted).send({ email, password: PASSWORD });
    expect(login.status).toBe(200);
    const issued = cookieOf(login);
    expect(issued).toMatch(/^aw_session=.+/);
    expect(issued).not.toBe(planted);
    expect((await request(t.app).get('/api/me').set('Cookie', planted)).body.user ?? null).toBeNull();
    expect((await request(t.app).get('/api/me').set('Cookie', issued)).body.user?.email).toBe(email);

    // Two logins give two different tokens (no deterministic or reused token).
    const again = await request(t.app).post('/auth/login').set(SAME).send({ email, password: PASSWORD });
    expect(cookieOf(again)).not.toBe(issued);
  });
});

describe('/api/analyses/:id/source path handling', () => {
  const attempts = [
    '../../../../etc/passwd',
    '..%2f..%2f..%2fetc%2fpasswd',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    '..\\..\\..\\Windows\\win.ini',
    'lib/../../../../etc/passwd',
    'lib/ai/classify.ts/../../../../../etc/passwd',
  ];
  it.each(attempts)('answers 404 (never file content) for %j', async p => {
    const res = await alice.get(`/api/analyses/${doneId}/source`).query({ path: p });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(JSON.stringify(res.body)).not.toMatch(/root:|\[fonts\]|\[extensions\]/);
  });

  it('a NUL byte in the path never returns file content and never leaks internals', async () => {
    const res = await alice.get(`/api/analyses/${doneId}/source`).query({ path: 'package.json\u0000.ts' });
    expect(res.status).not.toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/invalid byte sequence|0x00|postgres|pglite|stack/i);
  });

  // BUG (reported in docs/agent-notes/A8-qa.md): Postgres rejects the NUL byte in the query parameter and the route
  // answers 500 INTERNAL (logged as a server error) instead of a 4xx. Flip to `it` once SourceQuery rejects \u0000.
  it.fails('BUG: a NUL byte in the path is a client error (4xx), not a 500', async () => {
    const res = await alice.get(`/api/analyses/${doneId}/source`).query({ path: 'package.json\u0000.ts' });
    expect(res.status).toBeLessThan(500);
  });

  it('still serves a legitimate path, with secrets redacted', async () => {
    const res = await alice.get(`/api/analyses/${doneId}/source`).query({ path: 'lib/ai/classify.ts' });
    expect(res.status).toBe(200);
    expect(res.body.text).toContain('classify');
    expect(res.body.text).not.toContain(SECRET_ANTHROPIC);
  });
});

describe('request bodies', () => {
  it('rejects a body over the API limit (25 MB) with 413 and the standard error shape', async () => {
    const big = JSON.stringify({ fixture: 'helpdesk', pad: 'x'.repeat(26 * 1024 * 1024) });
    const res = await alice.post('/api/analyses').set(SAME).set('Content-Type', 'application/json').send(big);
    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(typeof res.body.error.requestId).toBe('string');
  });

  it('rejects an /auth body over 10 kB with 413', async () => {
    const res = await request(t.app)
      .post('/auth/login')
      .set(SAME)
      .send({ email: 'x@example.com', password: 'p'.repeat(11 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it.each([
    ['/api/analyses', '{"fixture": "helpdesk",'],
    ['/api/analyses', "{'fixture':'helpdesk'}"],
    ['/auth/login', '{"email":'],
  ])('answers malformed JSON on %s with 400 and no parser internals', async (url, body) => {
    const agent = url.startsWith('/api') ? alice : request.agent(t.app);
    const res = await agent.post(url).set(SAME).set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('The request body is not valid JSON.');
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/SyntaxError|at JSON\.parse|node_modules|body-parser|stack/i);
  });
});

describe('SSE connection cap on the real events route', () => {
  it('allows 5 concurrent streams per user and answers the 6th with 429', async () => {
    // Hold a job in the running state so its stream stays open (a finished job ends the stream at once).
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    t.setHook(() => gate);
    const server = http.createServer(t.app);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const controllers: AbortController[] = [];
    try {
      const created = await alice.post('/api/analyses').set(SAME).send({ fixture: 'nextjs-chat' });
      const id = created.body.id as string;
      await waitForJob(t.rt, id, j => j.status === 'running');
      const me = await alice.get('/api/me');
      expect(me.status).toBe(200);
      // supertest's agent keeps the cookie; replay it on raw fetch connections.
      const login = await request(t.app).post('/auth/login').set(SAME).send({ email: me.body.user.email, password: PASSWORD });
      const cookie = cookieOf(login);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const open = async () => {
        const ctl = new AbortController();
        controllers.push(ctl);
        const r = await fetch(`${base}/api/v1/analyses/${id}/events`, { headers: { Cookie: cookie }, signal: ctl.signal });
        return r;
      };
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await open()).status);
      const sixth = await open();
      expect(statuses).toEqual([200, 200, 200, 200, 200]);
      expect(sixth.status).toBe(429);
      expect(sixth.headers.get('content-type')).toMatch(/application\/json/);
      const body = (await sixth.json()) as { error: { code: string } };
      expect(body.error.code).toBe('RATE_LIMITED');
    } finally {
      for (const c of controllers) c.abort();
      release();
      t.setHook(null);
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  });
});

describe('security headers on every kind of response', () => {
  const checkHeaders = (res: { headers: Record<string, string | string[] | undefined> }, label: string) => {
    const h = res.headers;
    expect(h['x-content-type-options'], label).toBe('nosniff');
    expect(String(h['content-security-policy']), label).toMatch(/default-src 'self'/);
    expect(String(h['content-security-policy']), label).toMatch(/frame-ancestors/);
    expect(h['referrer-policy'], label).toBeTruthy();
    expect(h['x-powered-by'], label).toBeUndefined();
    expect(h['access-control-allow-origin'], label).toBeUndefined();
    expect(h['x-request-id'], label).toBeTruthy();
  };

  it('JSON 200, 202, 400, 401, 403, 404 (API and non-API), 413, health, ready, metrics and auth responses', async () => {
    const anon = request(t.app);
    const cases: [string, Promise<request.Response>][] = [
      ['200 json', alice.get(`/api/analyses/${doneId}`)],
      ['202 create', alice.post('/api/analyses').set(SAME).send({ fixture: 'helpdesk' })],
      ['400 validation', alice.post('/api/analyses').set(SAME).send({})],
      ['400 malformed', alice.post('/api/analyses').set(SAME).set('Content-Type', 'application/json').send('{')],
      ['401', anon.get('/api/analyses')],
      ['403 cross-site', alice.post('/api/analyses').set('Origin', 'https://evil.example').send({ fixture: 'helpdesk' })],
      ['404 api', alice.get('/api/does-not-exist')],
      ['404 other', anon.get('/definitely-not-a-page')],
      ['404 analysis', alice.get('/api/analyses/00000000-0000-4000-8000-000000000000')],
      [
        '413',
        anon
          .post('/auth/login')
          .set(SAME)
          .send({ password: 'p'.repeat(20_000) }),
      ],
      ['health', anon.get('/health')],
      ['ready', anon.get('/ready')],
      ['metrics', anon.get('/metrics')],
      ['auth 401', anon.post('/auth/login').set(SAME).send({ email: 'nobody@example.com', password: PASSWORD })],
    ];
    for (const [label, p] of cases) checkHeaders(await p, label);
  });

  it('on a server-sent events stream', async () => {
    const res = await alice
      .get(`/api/analyses/${doneId}/events`)
      .buffer(true)
      .parse((r, cb) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString()));
        r.on('end', () => cb(null, body));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    checkHeaders(res, 'sse');
  });
});

describe('secrets are never echoed in error bodies', () => {
  const secrets = [SECRET_ANTHROPIC, SECRET_AWS, 'ghp_' + 'Z'.repeat(36)];
  it('not from a rejected repo URL, branch, login, key or settings body', async () => {
    const responses = await Promise.all([
      alice
        .post('/api/analyses')
        .set(SAME)
        .send({ repoUrl: `https://github.com/a/b?token=${SECRET_ANTHROPIC}` }),
      alice
        .post('/api/analyses')
        .set(SAME)
        .send({ repoUrl: `https://${SECRET_AWS}:x@github.com/a/b` }),
      alice
        .post('/api/analyses')
        .set(SAME)
        .send({ repoUrl: 'https://github.com/a/b', branch: `--upload-pack=${secrets[2]}` }),
      request(t.app).post('/auth/login').set(SAME).send({ email: 'nobody@example.com', password: SECRET_ANTHROPIC }),
      request(t.app)
        .post('/auth/signup')
        .set(SAME)
        .send({ email: `not-an-email-${SECRET_AWS}`, password: SECRET_ANTHROPIC }),
      alice.put(`/api/analyses/${doneId}/keys`).set(SAME).send({ provider: 'anthropic', key: SECRET_ANTHROPIC }),
      alice.put(`/api/analyses/${doneId}/keys`).set(SAME).send({ provider: 'nope', key: SECRET_ANTHROPIC }),
    ]);
    for (const r of responses) {
      expect(r.status, JSON.stringify(r.body)).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      const text = JSON.stringify(r.body);
      for (const s of secrets) expect(text, `status ${r.status}: ${text}`).not.toContain(s);
      expect(text).not.toMatch(/\bat [\w.<>]+ \(|node_modules|\.ts:\d+/); // no stack traces
    }
  });

  // BUG (reported in docs/agent-notes/A8-qa.md): zod enum errors copy the received value into error.details
  // ("Invalid enum value. Expected 'INR' | 'USD', received '<value>'"), so whatever the client typed into an enum field
  // is reflected back verbatim. Impact is low (the requester sees their own input) but it breaks the rule that error
  // bodies never carry secrets, and the same text would reach any log that records error details.
  it.fails('BUG: an enum validation error does not reflect the submitted value', async () => {
    const r = await alice.put('/api/settings').set(SAME).send({ currency: SECRET_AWS });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain(SECRET_AWS);
  });
});
