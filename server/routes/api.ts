/**
 * The JSON API. Mounted twice: at /api/v1 (versioned) and at /api (the paths the current UI calls). The two mounts
 * differ only where the legacy UI needs the old shape:
 *   GET /analyses          /api: array of summaries (next cursor in the X-Next-Cursor header); /api/v1: { items, nextCursor }
 *   GET /analyses/:id/events  /api: unnamed `data:` frames in the legacy "Live" shape; /api/v1: streamProgress frames as-is
 * Every analysis route checks ownership (another user's id is a 404). Every body/params/query is validated with zod.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { Router, type Request } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Quality } from '../../lib/types';
import {
  FilesQuery,
  FIXTURES,
  BranchesQuery,
  CallSiteVolumeBody,
  CreateAnalysisBody,
  EvaluationEstimateBody,
  EvaluationStartBody,
  FindingFeedbackBody,
  PageQuery,
  IdParam,
  ListAnalysesQuery,
  OptimiseBody,
  SettingsBody,
  UsageImportBody,
} from '../api/schemas';
import { requireUser } from '../authn';
import type { UserRecord } from '../contracts/auth';
import { TERMINAL_JOB_STATUSES, type ProgressEvent } from '../contracts/jobs';
import { DEFAULT_SETTINGS } from '../db/repositories/userData';
import { findings as findingsTable } from '../db/schema';
import { canStoreSecrets, seal } from '../engine/gate/crypto';
import { listBranches } from '../engine/source';
import { monthlyCost, PRICES, pricingAsOf, pricingReport, pricingStatus, stalePrices } from '../engine/tokenwise/pricing';
import { badRequest, notFound, unauthenticated } from '../http/errors';
import { createRateLimiters, sseConnectionCap } from '../http/rateLimit';
import { parsed, validate } from '../http/validate';
import { streamProgress } from '../queue/sse';
import type { Runtime } from '../runtime';
import { assembleAnalysis } from '../services/assembler';
import { listUserRepos } from '../services/github';
import { legacyStatus, qualityFromDb, toSummary } from '../services/legacyMap';

const ListQuery = ListAnalysesQuery.extend({ limit: z.coerce.number().int().min(1).max(100).optional() });
const SourceQuery = z.object({ path: z.string().min(1).max(1000) });
const FindingParams = z.object({ id: z.string().uuid(), fid: z.string().min(1).max(200) });
const RecParams = z.object({ id: z.string().uuid(), rid: z.string().uuid() });
const VolumeBody = CallSiteVolumeBody.extend({ siteId: z.string().min(1).max(400) });
const KeyBody = z.object({ provider: z.enum(['openai', 'anthropic']), key: z.string().trim().min(8).max(400).nullable() });
const EstimateBody = EvaluationEstimateBody.extend({ n: z.number().int().min(1).max(1000).optional() });

function me(req: Request): UserRecord {
  if (!req.user) throw unauthenticated();
  return req.user;
}
const isV1 = (req: Request): boolean => req.baseUrl.startsWith('/api/v1');
/** The UI's user shape (it shows `login`); never the password hash. */
export function legacyUser(u: UserRecord) {
  return { id: u.id, login: u.name || u.email?.split('@')[0] || 'user', name: u.name, email: u.email, avatarUrl: u.avatarUrl };
}

export function apiRouter(rt: Runtime): Router {
  const { data, services } = rt;
  const limiters = createRateLimiters(rt.rateLimits);
  // A second, independent per-user limiter for the expensive actions (prompt rewrites, replays). Kept in process memory:
  // sharing the Redis store would share the 'analysis' key prefix with the create limiter above.
  const expensive = createRateLimiters({ analysisCreate: { windowMs: 10 * 60_000, limit: 20 } }).analysisCreate;
  const sseCap = sseConnectionCap(5);
  const r = Router();
  r.use(limiters.general);
  r.use(express.json({ limit: '25mb' }));

  /* ------------------------------------------------------------------ public */
  r.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  r.get('/me', (req, res) => {
    res.json({
      user: req.user ? legacyUser(req.user) : null,
      auth: { github: !!(rt.env.GITHUB_CLIENT_ID && rt.env.GITHUB_CLIENT_SECRET), dev: rt.env.ARCWISE_GUEST },
    });
  });

  r.get('/config', async (req, res) => {
    res.json({
      llm: rt.llm.available,
      /** No source is sent to a model unless the user opts in per analysis (consentSendToLlm). */
      llmConsentRequired: true,
      canStoreKeys: canStoreSecrets(),
      settings: req.user ? await data.userData.getSettings(req.user.id) : DEFAULT_SETTINGS,
      fixtures: FIXTURES.filter(n => existsSync(path.join(rt.fixturesDir, n))),
      pricingAsOf: pricingAsOf(),
      stalePrices: stalePrices().length,
      pricing: pricingStatus(),
      github: !!(rt.env.GITHUB_CLIENT_ID && rt.env.GITHUB_CLIENT_SECRET),
    });
  });

  // Validation reports are shareable by link (random UUID): the report and recommendation title only, never source.
  r.get('/reports/:vid', validate({ params: z.object({ vid: z.string().max(64) }) }), async (req, res) => {
    const hit = await services.evaluation.report(String(req.params.vid));
    if (!hit) throw notFound('Report');
    res.json(hit);
  });

  /* ------------------------------------------------------------------ signed in from here on */
  r.use(requireUser());

  r.get('/repos', async (req, res) => {
    const u = me(req);
    res.json(await listUserRepos(u, rt.githubTokens.get(u.id), rt.fetchImpl));
  });

  r.get('/settings', async (req, res) => {
    res.json(await data.userData.getSettings(me(req).id));
  });
  r.put('/settings', validate({ body: SettingsBody }), async (req, res) => {
    const u = me(req);
    const b = parsed(SettingsBody, req.body);
    const cur = await data.userData.getSettings(u.id);
    res.json(
      await data.userData.saveSettings(u.id, { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) }),
    );
  });

  r.get('/branches', validate({ query: BranchesQuery }), async (req, res) => {
    const q = parsed(BranchesQuery, req.query);
    res.json(await listBranches(q.url, { log: req.log }));
  });

  r.get('/pricing', (_req, res) => {
    res.json({ ...pricingReport(), asOf: pricingAsOf(), models: PRICES, example: monthlyCost('gpt-4o', 1000, 1000, 100) });
  });

  /* ------------------------------------------------------------------ analyses */
  r.get('/analyses', validate({ query: ListQuery }), async (req, res) => {
    const q = parsed(ListQuery, req.query);
    const page = await services.analyses.list(me(req).id, { limit: q.limit ?? (isV1(req) ? 25 : 100), cursor: q.cursor, status: q.status });
    if (isV1(req)) {
      res.json({ items: page.items.map(i => ({ ...toSummary(i), status: i.status, attempts: i.attempts })), nextCursor: page.nextCursor });
      return;
    }
    if (page.nextCursor) res.setHeader('X-Next-Cursor', page.nextCursor);
    res.json(page.items.map(toSummary));
  });

  r.post('/analyses', limiters.analysisCreate, validate({ body: CreateAnalysisBody }), async (req, res) => {
    const b = parsed(CreateAnalysisBody, req.body);
    const key = req.get('idempotency-key');
    if (key !== undefined && !/^[A-Za-z0-9._:-]{8,128}$/.test(key))
      throw badRequest('Idempotency-Key must be 8 to 128 characters of [A-Za-z0-9._:-].');
    const out = await services.analyses.create(me(req).id, b, { idempotencyKey: key, requestId: req.id });
    res.status(out.created ? 202 : 200).json({ id: out.id, created: out.created });
  });

  r.get('/analyses/:id', validate({ params: IdParam }), async (req, res) => {
    const asm = await assembleAnalysis(data, me(req).id, String(req.params.id));
    if (!asm) throw notFound('Analysis');
    res.json(asm.analysis);
  });

  // Permanent: removes the analysis, its findings, call sites, experiments and stored source.
  r.delete('/analyses/:id', validate({ params: IdParam }), async (req, res) => {
    res.json(await services.analyses.remove(me(req).id, String(req.params.id), req.id));
  });

  r.post('/analyses/:id/cancel', validate({ params: IdParam }), async (req, res) => {
    res.json(await services.analyses.cancel(me(req).id, String(req.params.id)));
  });

  r.get('/analyses/:id/source', validate({ params: IdParam, query: SourceQuery }), async (req, res) => {
    const q = parsed(SourceQuery, req.query);
    const f = await data.readers.getFile(me(req).id, String(req.params.id), q.path);
    if (!f || f.content == null) throw notFound('Source for that file');
    res.json({ text: f.content });
  });

  // Paged readers (cursor pagination) for large repositories; the legacy document above stays whole for the UI.
  r.get('/analyses/:id/files', validate({ params: IdParam, query: FilesQuery }), async (req, res) => {
    const u = me(req);
    const id = String(req.params.id);
    const q = parsed(FilesQuery, req.query);
    if (!(await data.analyses.getForUser(u.id, id))) throw notFound('Analysis');
    const inCycle = q.inCycle === undefined ? undefined : q.inCycle === '1' || q.inCycle === 'true';
    res.json(await data.readers.listFiles(u.id, id, { limit: q.limit, cursor: q.cursor, layer: q.layer, pathContains: q.q, inCycle }));
  });
  r.get('/analyses/:id/edges', validate({ params: IdParam, query: PageQuery }), async (req, res) => {
    const u = me(req);
    const id = String(req.params.id);
    const q = parsed(PageQuery, req.query);
    if (!(await data.analyses.getForUser(u.id, id))) throw notFound('Analysis');
    res.json(await data.readers.listEdges(u.id, id, { limit: q.limit, cursor: q.cursor }));
  });
  r.get('/analyses/:id/graph', validate({ params: IdParam }), async (req, res) => {
    const u = me(req);
    const id = String(req.params.id);
    if (!(await data.analyses.getForUser(u.id, id))) throw notFound('Analysis');
    res.json(await data.readers.graphSummary(u.id, id));
  });

  // Live progress over server-sent events: snapshot first, then updates; Last-Event-ID honoured (seq).
  r.get('/analyses/:id/events', validate({ params: IdParam }), sseCap, async (req, res) => {
    const u = me(req);
    const id = String(req.params.id);
    const d = await data.analyses.getForUser(u.id, id);
    if (!d) throw notFound('Analysis');
    const legacy = !isV1(req);
    let recStatus: [string, Quality][] = [];
    const getJob = async () => {
      const job = await data.jobs.get(id);
      if (!job || job.userId !== u.id) return null;
      if (legacy) recStatus = (await data.readers.listRecommendations(u.id, id)).map(x => [x.id, qualityFromDb(x.status)]);
      return job;
    };
    if (legacy) {
      // Translate streamProgress frames into the unnamed `data:` frames (Live shape) the current UI listens for.
      const write = res.write.bind(res) as (chunk: string) => boolean;
      const translate = (chunk: string): string => {
        const m = /^(?:id: (\d+)\n)?event: progress\ndata: (.*)\n\n$/s.exec(chunk);
        if (!m) return chunk;
        const e = JSON.parse(m[2]) as ProgressEvent;
        const live = {
          status: legacyStatus(e.status),
          error: e.status === 'cancelled' ? 'The analysis was cancelled.' : (e.errorMessage ?? undefined),
          stages: e.stages,
          recStatus,
          progress: services.evaluation.progress.get(id) ?? null,
        };
        return `${m[1] ? `id: ${m[1]}\n` : ''}data: ${JSON.stringify(live)}\n\n`;
      };
      (res as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) =>
        write(typeof chunk === 'string' ? translate(chunk) : String(chunk));
    }
    await streamProgress({
      req,
      res,
      analysisId: id,
      getJob,
      bus: rt.bus,
      staleAfterMs: rt.env.JOB_STALE_AFTER_MS,
      log: req.log,
      // A finished job ends the stream; the legacy UI reconnects to pick up replay results, so slow that down.
      retryMs: TERMINAL_JOB_STATUSES.includes(d.status) ? 5_000 : 3_000,
    });
  });

  r.patch('/analyses/:id/findings/:fid', validate({ params: FindingParams, body: FindingFeedbackBody }), async (req, res) => {
    const u = me(req);
    const id = String(req.params.id);
    const fid = String(req.params.fid);
    const d = await data.analyses.getForUser(u.id, id);
    if (!d) throw notFound('Analysis');
    const prints = await data.handle.db
      .select({ fp: findingsTable.fingerprint })
      .from(findingsTable)
      .where(eq(findingsTable.analysisId, id));
    const mine = new Set(prints.map(p => p.fp));
    if (!mine.has(fid)) throw notFound('Finding');
    await data.userData.setFeedback(u.id, d.repositoryId, fid, parsed(FindingFeedbackBody, req.body).status);
    const all = await data.userData.listFeedback(u.id, d.repositoryId);
    res.json({ feedback: Object.fromEntries(Object.entries(all).filter(([k]) => mine.has(k))) });
  });

  r.patch('/analyses/:id/callsites', validate({ params: IdParam, body: VolumeBody }), async (req, res) => {
    const b = parsed(VolumeBody, req.body);
    res.json(await services.cost.setVolume(me(req).id, String(req.params.id), b.siteId, b.callsPerMonth));
  });

  r.post('/analyses/:id/usage', validate({ params: IdParam, body: UsageImportBody }), async (req, res) => {
    const b = parsed(UsageImportBody, req.body);
    res.json(await services.cost.importUsage(me(req).id, String(req.params.id), b.name, b.text));
  });

  r.post('/analyses/:id/optimise', expensive, validate({ params: IdParam, body: OptimiseBody }), async (req, res) => {
    res.json(await services.cost.optimise(me(req).id, String(req.params.id), parsed(OptimiseBody, req.body).siteId));
  });

  /* ------------------------------------------------------------------ quality gate */
  const keyStatus = async (userId: string) => {
    const s = await data.userData.providerKeyStatus(userId);
    return { openai: !!s.openai, anthropic: !!s.anthropic, canStore: canStoreSecrets() };
  };
  r.get('/analyses/:id/keys', validate({ params: IdParam }), async (req, res) => {
    const u = me(req);
    if (!(await data.analyses.getForUser(u.id, String(req.params.id)))) throw notFound('Analysis');
    res.json(await keyStatus(u.id));
  });
  r.put('/analyses/:id/keys', validate({ params: IdParam, body: KeyBody }), async (req, res) => {
    const u = me(req);
    if (!(await data.analyses.getForUser(u.id, String(req.params.id)))) throw notFound('Analysis');
    const b = parsed(KeyBody, req.body);
    if (b.key) {
      if (!canStoreSecrets())
        throw badRequest('This server has no ARCWISE_ENCRYPTION_KEY, so keys cannot be stored. Pass the key with the replay instead.');
      await data.userData.saveProviderKey(u.id, b.provider, seal(b.key), b.key.slice(-4));
      await data.auth.recordAudit({
        userId: u.id,
        eventType: 'key.save',
        resourceType: 'provider_key',
        resourceId: b.provider,
        requestId: req.id,
      });
    } else await data.userData.deleteProviderKey(u.id, b.provider);
    res.json(await keyStatus(u.id));
  });

  r.post('/analyses/:id/recommendations/:rid/estimate', validate({ params: RecParams, body: EstimateBody }), async (req, res) => {
    const b = parsed(EstimateBody, req.body);
    res.json(await services.evaluation.estimate(me(req).id, String(req.params.id), String(req.params.rid), b.n));
  });

  r.post(
    '/analyses/:id/recommendations/:rid/validate',
    expensive,
    validate({ params: RecParams, body: EvaluationStartBody }),
    async (req, res) => {
      const b = parsed(EvaluationStartBody, req.body);
      const out = await services.evaluation.start(me(req).id, String(req.params.id), String(req.params.rid), b);
      res.status(202).json({ started: true, experimentId: out.experimentId });
    },
  );

  return r;
}
