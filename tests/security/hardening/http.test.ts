import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireSameOrigin } from '../../../server/http/csrf';
import { errorHandler } from '../../../server/http/errors';
import { createLogger } from '../../../server/http/logger';
import { createRateLimiters, sseConnectionCap } from '../../../server/http/rateLimit';
import type { RedisSendCommand } from '../../../server/http/rateLimit';
import { CSP_DIRECTIVES, noCors, securityHeaders } from '../../../server/http/securityHeaders';

const log = createLogger('silent');

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ headers */

describe('securityHeaders', () => {
  const app = (isProd: boolean) => {
    const a = express();
    a.use(securityHeaders({ isProd }));
    a.get('/', (_req, res) => res.send('ok'));
    return a;
  };

  function parseCsp(value: string): Map<string, string[]> {
    return new Map(
      value
        .split(';')
        .map(d => d.trim())
        .filter(Boolean)
        .map(d => {
          const [name, ...sources] = d.split(/\s+/);
          return [name, sources] as [string, string[]];
        }),
    );
  }

  it('sends the specified CSP, and it parses into the expected directives', async () => {
    const res = await request(app(true)).get('/');
    const csp = parseCsp(res.headers['content-security-policy']);
    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('script-src')).toEqual(["'self'", "'unsafe-inline'"]);
    expect(csp.get('style-src')).toEqual(["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com']);
    expect(csp.get('font-src')).toEqual(["'self'", 'https://fonts.gstatic.com', 'data:']);
    expect(csp.get('img-src')).toEqual(["'self'", 'data:', 'https://avatars.githubusercontent.com']);
    expect(csp.get('connect-src')).toEqual(["'self'"]);
    expect(csp.get('frame-src')).toEqual(["'self'"]);
    expect(csp.get('frame-ancestors')).toEqual(["'self'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(csp.get('form-action')).toEqual(["'self'"]);
    expect(csp.has('upgrade-insecure-requests')).toBe(false); // would break plain-http development
    expect(csp.size).toBe(Object.keys(CSP_DIRECTIVES).length);
  });

  it('development differs from production only by allowing eval in script-src (Next.js dev runtime)', async () => {
    const dev = parseCsp((await request(app(false)).get('/')).headers['content-security-policy']);
    const prod = parseCsp((await request(app(true)).get('/')).headers['content-security-policy']);
    expect(dev.get('script-src')).toEqual([...(prod.get('script-src') ?? []), "'unsafe-eval'"]);
    for (const [k, v] of prod) if (k !== 'script-src') expect(dev.get(k)).toEqual(v);
    expect(dev.size).toBe(prod.size);
  });

  it('never allows wildcards or remote scripts', async () => {
    const csp = (await request(app(true)).get('/')).headers['content-security-policy'];
    expect(csp).not.toMatch(/\*|script-src[^;]*https?:|unsafe-eval/);
  });

  it('sets the other hardening headers', async () => {
    const h = (await request(app(false)).get('/')).headers;
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(h['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
    expect(h['cross-origin-opener-policy']).toBe('same-origin');
    expect(h['x-frame-options']).toBe('SAMEORIGIN');
    expect(h['x-powered-by']).toBeUndefined();
  });

  it('sends HSTS only in production', async () => {
    expect((await request(app(false)).get('/')).headers['strict-transport-security']).toBeUndefined();
    const prod = (await request(app(true)).get('/')).headers['strict-transport-security'];
    expect(prod).toMatch(/max-age=15552000/);
    expect(prod).toContain('includeSubDomains');
  });
});

describe('noCors', () => {
  const app = () => {
    const a = express();
    a.use(noCors());
    a.all('/api/x', (_req, res) => res.json({ ok: true }));
    a.use(errorHandler(log));
    return a;
  };

  it('rejects a cross-origin preflight with 403 and no Access-Control-* headers', async () => {
    const res = await request(app())
      .options('/api/x')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(Object.keys(res.headers).filter(h => h.startsWith('access-control-'))).toEqual([]);
  });

  it('emits no Access-Control-* headers on normal responses, even for a cross-origin Origin', async () => {
    const res = await request(app()).get('/api/x').set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
    expect(Object.keys(res.headers).filter(h => h.startsWith('access-control-'))).toEqual([]);
  });

  it('blocks a downstream handler from adding CORS headers', async () => {
    const a = express();
    a.use(noCors());
    a.get('/leaky', (_req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('X-Other', 'kept');
      res.send('x');
    });
    const res = await request(a).get('/leaky');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['x-other']).toBe('kept');
  });

  it('lets a plain same-origin OPTIONS (no preflight header) through', async () => {
    expect((await request(app()).options('/api/x')).status).toBe(200);
  });
});

/* ------------------------------------------------------------------ CSRF */

describe('requireSameOrigin', () => {
  const HOST = 'app.example.com';
  const app = (opts?: Parameters<typeof requireSameOrigin>[0]) => {
    const a = express();
    a.use(requireSameOrigin(opts));
    a.all('/x', (_req, res) => res.json({ ok: true }));
    a.use(errorHandler(log));
    return a;
  };
  type Case = [string, string, Record<string, string>, number];
  const cases: Case[] = [
    // [name, method, headers, expected status]
    ['GET is never checked, even cross-site', 'get', { Origin: 'https://evil.com', 'Sec-Fetch-Site': 'cross-site' }, 200],
    ['HEAD passes', 'head', { Origin: 'https://evil.com' }, 200],
    ['POST with matching Origin', 'post', { Origin: `https://${HOST}` }, 200],
    ['POST with matching Origin on http', 'post', { Origin: `http://${HOST}` }, 200],
    ['POST with other Origin', 'post', { Origin: 'https://evil.com' }, 403],
    ['POST with suffix-confusion Origin', 'post', { Origin: `https://${HOST}.evil.com` }, 403],
    ['POST with prefix-confusion Origin', 'post', { Origin: `https://evil.com/${HOST}` }, 403],
    ['POST with Origin carrying userinfo trick', 'post', { Origin: `https://${HOST}@evil.com` }, 403],
    ['POST with different port', 'post', { Origin: `https://${HOST}:8443` }, 403],
    ['POST with Origin: null', 'post', { Origin: 'null' }, 403],
    ['POST with garbage Origin', 'post', { Origin: 'not a url' }, 403],
    ['POST with non-http Origin', 'post', { Origin: 'chrome-extension://abc' }, 403],
    ['PUT cross-origin', 'put', { Origin: 'https://evil.com' }, 403],
    ['PATCH cross-origin', 'patch', { Origin: 'https://evil.com' }, 403],
    ['DELETE cross-origin', 'delete', { Origin: 'https://evil.com' }, 403],
    ['POST with matching Referer, no Origin', 'post', { Referer: `https://${HOST}/page?a=1` }, 200],
    ['POST with other Referer, no Origin', 'post', { Referer: 'https://evil.com/page' }, 403],
    ['Origin wins over a matching Referer', 'post', { Origin: 'https://evil.com', Referer: `https://${HOST}/` }, 403],
    ['Sec-Fetch-Site same-origin, no Origin', 'post', { 'Sec-Fetch-Site': 'same-origin' }, 200],
    ['Sec-Fetch-Site cross-site even with a matching Origin', 'post', { 'Sec-Fetch-Site': 'cross-site', Origin: `https://${HOST}` }, 403],
    ['Sec-Fetch-Site same-site (sibling subdomain)', 'post', { 'Sec-Fetch-Site': 'same-site', Origin: `https://evil.${HOST}` }, 403],
    ['no Origin, no Referer, no cookie (curl)', 'post', {}, 200],
    ['no Origin, no Referer, unrelated cookie', 'post', { Cookie: 'theme=dark' }, 200],
    ['no Origin, no Referer, session cookie', 'post', { Cookie: 'aw_session=abc' }, 403],
    ['no Origin, no Referer, production session cookie', 'post', { Cookie: 'theme=dark; __Host-aw_session=abc' }, 403],
    ['lookalike cookie name is not a session', 'post', { Cookie: 'xaw_session=abc' }, 200],
  ];

  it.each(cases)('%s', async (_name, method, headers, status) => {
    let req = (request(app()) as unknown as Record<string, (u: string) => request.Test>)[method]('/x').set('Host', HOST);
    for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
    expect((await req).status).toBe(status);
  });

  it('rejects with the standard error body', async () => {
    const res = await request(app()).post('/x').set('Host', HOST).set('Origin', 'https://evil.com');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', message: 'Cross-site request refused.' });
  });

  it('accepts an explicitly allowed public host when a proxy rewrites Host', async () => {
    const res = await request(app({ allowedHosts: ['arcwise.example.org'] }))
      .post('/x')
      .set('Host', 'internal:3000')
      .set('Origin', 'https://arcwise.example.org');
    expect(res.status).toBe(200);
  });
});

/* ------------------------------------------------------------------ rate limits */

describe('rate limiting', () => {
  const limited = (trustProxy: number | boolean, handlerLimit = 2) => {
    const a = express();
    a.set('trust proxy', trustProxy);
    const { general } = createRateLimiters({ general: { limit: handlerLimit, windowMs: 60_000 } });
    a.use(general);
    a.get('/x', (_req, res) => res.json({ ok: true }));
    a.use(errorHandler(log));
    return a;
  };

  it('trips after the limit with a standardised 429 and Retry-After', async () => {
    const a = limited(0);
    expect((await request(a).get('/x')).status).toBe(200);
    expect((await request(a).get('/x')).status).toBe(200);
    const res = await request(a).get('/x');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(res.headers['ratelimit']).toBeDefined();
  });

  it('resets when the window passes (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const a = limited(0);
    await request(a).get('/x');
    await request(a).get('/x');
    expect((await request(a).get('/x')).status).toBe(429);
    await vi.advanceTimersByTimeAsync(60_001);
    expect((await request(a).get('/x')).status).toBe(200);
  });

  it('with TRUST_PROXY=0 a forged X-Forwarded-For cannot change the key (S-3)', async () => {
    const a = limited(0);
    const statuses: number[] = [];
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4']) {
      statuses.push((await request(a).get('/x').set('X-Forwarded-For', ip)).status);
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
  });

  it('with TRUST_PROXY=1 the proxy-supplied address IS the key (proves the setting is what matters)', async () => {
    const a = limited(1);
    const statuses: number[] = [];
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3', '1.1.1.1', '1.1.1.1']) {
      statuses.push((await request(a).get('/x').set('X-Forwarded-For', ip)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 429]);
  });

  it('keeps the general, auth and analysis limiters independent', async () => {
    const a = express();
    const l = createRateLimiters({ auth: { limit: 1, windowMs: 60_000 }, general: { limit: 100, windowMs: 60_000 } });
    a.use('/auth', l.auth, (_req, res) => void res.json({}));
    a.use('/api', l.general, (_req, res) => void res.json({}));
    a.use(errorHandler(log));
    expect((await request(a).get('/auth/x')).status).toBe(200);
    expect((await request(a).get('/auth/x')).status).toBe(429);
    expect((await request(a).get('/api/x')).status).toBe(200);
  });

  it('keys analysis creation by user when signed in, so one user cannot use another IP to bypass', async () => {
    const a = express();
    a.set('trust proxy', 1);
    const l = createRateLimiters({ analysisCreate: { limit: 1, windowMs: 60_000 } });
    a.use((req, _res, next) => {
      const uid = req.get('x-test-user');
      if (uid) req.user = { id: uid } as NonNullable<typeof req.user>;
      next();
    });
    a.post('/a', l.analysisCreate, (_req, res) => void res.json({}));
    a.use(errorHandler(log));
    expect((await request(a).post('/a').set('X-Test-User', 'u1').set('X-Forwarded-For', '1.1.1.1')).status).toBe(200);
    expect((await request(a).post('/a').set('X-Test-User', 'u1').set('X-Forwarded-For', '9.9.9.9')).status).toBe(429);
    expect((await request(a).post('/a').set('X-Test-User', 'u2').set('X-Forwarded-For', '1.1.1.1')).status).toBe(200);
  });

  describe('with an injected Redis command function (fake, not a live Redis)', () => {
    function fakeRedis() {
      const kv = new Map<string, { n: number; expiresAt: number }>();
      const sent: string[][] = [];
      const sendCommand: RedisSendCommand = async (...args) => {
        sent.push(args);
        if (args[0] === 'SCRIPT') return `sha-${args[2].length}`;
        if (args[0] === 'EVALSHA') {
          const key = args[3];
          const windowMs = Number(args[4]);
          const now = Date.now();
          const e = kv.get(key);
          if (!e || e.expiresAt <= now) {
            kv.set(key, { n: 1, expiresAt: now + windowMs });
            return [1, windowMs];
          }
          e.n++;
          return [e.n, e.expiresAt - now];
        }
        if (args[0] === 'DECR') return 0;
        if (args[0] === 'DEL') return 0;
        throw new Error(`unexpected redis command ${args[0]}`);
      };
      return { sendCommand, sent, kv };
    }

    it('stores counters through the injected function under a namespaced key and enforces the limit', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const redis = fakeRedis();
      const a = express();
      a.set('trust proxy', 0);
      a.use(createRateLimiters({ redis, general: { limit: 2, windowMs: 60_000 } }).general);
      a.get('/x', (_req, res) => void res.json({}));
      a.use(errorHandler(log));
      expect((await request(a).get('/x')).status).toBe(200);
      expect((await request(a).get('/x')).status).toBe(200);
      expect((await request(a).get('/x')).status).toBe(429);
      expect([...redis.kv.keys()].every(k => k.startsWith('arcwise:rl:general:'))).toBe(true);
      expect(redis.sent.some(c => c[0] === 'EVALSHA')).toBe(true);
      vi.setSystemTime(Date.now() + 61_000);
      expect((await request(a).get('/x')).status).toBe(200);
    });

    it('shares counts between two app instances (two "processes") through the same Redis', async () => {
      const redis = fakeRedis();
      const build = () => {
        const a = express();
        a.set('trust proxy', 0);
        a.use(createRateLimiters({ redis, general: { limit: 2, windowMs: 60_000 } }).general);
        a.get('/x', (_req, res) => void res.json({}));
        a.use(errorHandler(log));
        return a;
      };
      const [p1, p2] = [build(), build()];
      expect((await request(p1).get('/x')).status).toBe(200);
      expect((await request(p2).get('/x')).status).toBe(200);
      expect((await request(p1).get('/x')).status).toBe(429);
    });
  });
});

describe('sseConnectionCap', () => {
  it('limits concurrent streams per user and frees the slot when the connection closes', async () => {
    const a = express();
    const open: express.Response[] = [];
    a.use((req, _res, next) => {
      const uid = req.get('x-test-user');
      if (uid) req.user = { id: uid } as NonNullable<typeof req.user>;
      next();
    });
    a.get('/events', sseConnectionCap(2), (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(': hi\n\n');
      open.push(res);
    });
    a.use(errorHandler(log));
    const server = a.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const connect = (user: string) =>
        new Promise<{ status: number; abort: () => void }>(resolve => {
          const ctl = new AbortController();
          void fetch(`http://127.0.0.1:${port}/events`, { headers: { 'x-test-user': user }, signal: ctl.signal })
            .then(r => {
              resolve({ status: r.status, abort: () => ctl.abort() });
              if (r.status !== 200) void r.body?.cancel();
            })
            .catch(() => undefined);
        });
      const c1 = await connect('u1');
      const c2 = await connect('u1');
      const c3 = await connect('u1');
      expect([c1.status, c2.status, c3.status]).toEqual([200, 200, 429]);
      expect((await connect('u2')).status).toBe(200); // another user is unaffected
      c1.abort();
      await vi.waitFor(async () => {
        const again = await connect('u1');
        expect(again.status).toBe(200);
        again.abort();
      });
    } finally {
      for (const r of open) r.end();
      server.closeAllConnections();
      server.close();
    }
  });
});
