import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CallSiteVolumeBody, CreateAnalysisBody, GraphQuery, PageQuery, SettingsBody } from '../../server/api/schemas';
import { errorHandler } from '../../server/http/errors';
import { createLogger } from '../../server/http/logger';
import { validate } from '../../server/http/validate';

const app = () => {
  const a = express();
  a.use(express.json());
  a.get('/q', validate({ query: PageQuery }), (req, res) => void res.json({ query: req.query }));
  a.post('/b', validate({ body: CreateAnalysisBody }), (req, res) => void res.json({ body: req.body }));
  a.get('/p/:id', validate({ params: z.object({ id: z.string().uuid() }) }), (req, res) => void res.json({ id: req.params.id }));
  a.use(errorHandler(createLogger('silent')));
  return a;
};

describe('validate()', () => {
  it('coerces and defaults query values, and replaces req.query with the parsed value', async () => {
    const res = await request(app()).get('/q').query({ limit: '10' });
    expect(res.body.query).toEqual({ limit: 10 });
    expect((await request(app()).get('/q')).body.query.limit).toBe(25);
  });

  it('rejects out-of-range paging with field-level details', async () => {
    const res = await request(app()).get('/q').query({ limit: '1000' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('limit');
  });

  it('requires exactly one of repoUrl or fixture', async () => {
    const a = app();
    expect((await request(a).post('/b').send({})).status).toBe(400);
    expect((await request(a).post('/b').send({ repoUrl: 'https://github.com/a/b', fixture: 'helpdesk' })).status).toBe(400);
    const ok = await request(a).post('/b').send({ repoUrl: 'https://github.com/a/b' });
    expect(ok.status).toBe(200);
    expect(ok.body.body.consentSendToLlm).toBe(false); // LLM consent defaults to OFF
  });

  it('strips unknown fields and refuses unknown fixtures', async () => {
    const a = app();
    expect((await request(a).post('/b').send({ fixture: 'not-a-fixture' })).status).toBe(400);
    const ok = await request(a).post('/b').send({ fixture: 'helpdesk', isAdmin: true });
    expect(ok.body.body).not.toHaveProperty('isAdmin');
  });

  it('rejects malformed path ids before any handler runs', async () => {
    expect((await request(app()).get('/p/not-a-uuid')).status).toBe(400);
  });
});

describe('schemas', () => {
  it('bounds numbers that would otherwise overflow or abuse downstream code', () => {
    expect(CallSiteVolumeBody.safeParse({ callsPerMonth: -1 }).success).toBe(false);
    expect(CallSiteVolumeBody.safeParse({ callsPerMonth: 1.5 }).success).toBe(false);
    expect(CallSiteVolumeBody.safeParse({ callsPerMonth: 1e12 }).success).toBe(false);
    expect(SettingsBody.safeParse({ defaultDelta: 0 }).success).toBe(false);
    expect(SettingsBody.safeParse({ fxAsOf: '24/11/2026' }).success).toBe(false);
  });

  it('parses graph query flags to booleans', () => {
    expect(GraphQuery.parse({ includeExternal: '1' }).includeExternal).toBe(true);
    expect(GraphQuery.parse({}).includeExternal).toBe(false);
    expect(GraphQuery.parse({}).maxNodes).toBe(300);
    expect(GraphQuery.safeParse({ maxNodes: '5' }).success).toBe(false);
  });
});
