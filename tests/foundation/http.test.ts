import express from 'express';
import request from 'supertest';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError, errorHandler, notFound, notFoundHandler } from '../../server/http/errors';
import { createLogger } from '../../server/http/logger';
import { requestId } from '../../server/http/requestId';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, stream };
}

function app() {
  const sink = capture();
  const log = createLogger('debug', sink.stream);
  const a = express();
  a.use(requestId());
  a.use(express.json({ limit: '1kb' }));
  a.get('/ok', (_req, res) => void res.json({ ok: true }));
  a.get('/missing', () => {
    throw notFound('Analysis');
  });
  a.get('/boom', () => {
    throw new Error('connection to db-prod-internal.example:5432 refused, password=hunter2');
  });
  a.post('/validate', req => {
    z.object({ url: z.string().url() }).parse(req.body);
  });
  a.get('/teapot', () => {
    throw new AppError('CONFLICT', 'already exists');
  });
  a.use(notFoundHandler());
  a.use(errorHandler(log));
  return { app: a, sink };
}

describe('request ids', () => {
  it('generates an id and echoes it in the header and the error body', async () => {
    const { app: a } = app();
    const res = await request(a).get('/missing');
    expect(res.status).toBe(404);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('accepts a well-formed incoming id and rejects a malicious one', async () => {
    const { app: a } = app();
    expect((await request(a).get('/ok').set('X-Request-Id', 'client-req-12345')).headers['x-request-id']).toBe('client-req-12345');
    const evil = await request(a).get('/ok').set('X-Request-Id', 'a b<script>');
    expect(evil.headers['x-request-id']).not.toContain('<');
  });
});

describe('error model', () => {
  it('returns a standard body with the right status for AppErrors', async () => {
    const { app: a } = app();
    const res = await request(a).get('/teapot');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', message: 'already exists' });
  });

  it('turns zod failures into 400 VALIDATION_FAILED with field details', async () => {
    const { app: a } = app();
    const res = await request(a).post('/validate').send({ url: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details[0].path).toBe('url');
  });

  it('never leaks internal error text for unexpected failures, but logs it', async () => {
    const { app: a, sink } = app();
    const res = await request(a).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL');
    expect(JSON.stringify(res.body)).not.toMatch(/db-prod-internal|hunter2/);
    expect(sink.lines.join('')).toContain('request failed'); // diagnosable server-side
  });

  it('maps oversized and malformed bodies to 413 and 400, not 500', async () => {
    const { app: a } = app();
    expect(
      (
        await request(a)
          .post('/validate')
          .send({ url: 'x'.repeat(5000) })
      ).status,
    ).toBe(413);
    expect((await request(a).post('/validate').set('content-type', 'application/json').send('{bad')).status).toBe(400);
  });

  it('answers unknown routes with a JSON 404', async () => {
    const { app: a } = app();
    const res = await request(a).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('logger redaction', () => {
  it('redacts credentials in nested objects and headers', () => {
    const { lines, stream } = capture();
    const log = createLogger('info', stream);
    log.info(
      {
        req: { headers: { cookie: 'aw_session=SECRETCOOKIE', authorization: 'Bearer SECRETTOKEN' } },
        user: { password: 'hunter2', apiKey: 'sk-SECRETKEY' },
      },
      'test',
    );
    const out = lines.join('');
    for (const s of ['SECRETCOOKIE', 'SECRETTOKEN', 'hunter2', 'SECRETKEY']) expect(out).not.toContain(s);
    expect(out).toContain('[redacted]');
  });
});
