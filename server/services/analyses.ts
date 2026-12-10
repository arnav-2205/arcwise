/**
 * Analysis lifecycle from the API's point of view: create (idempotent) and enqueue, cancel, delete, list.
 * Authorisation is ownership: every lookup carries the caller's user id, and another user's id is reported as not found.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { DataLayer, AnalysisRecord, Page, RepositoryRef } from '../db';
import { analyses } from '../db/schema';
import { initialStages } from '../engine/pipeline';
import { badRequest, notFound } from '../http/errors';
import type { JobQueue } from '../queue/types';
import { parseRefName, parseRepoUrl } from '../security/repoUrl';
import { TERMINAL_JOB_STATUSES } from '../contracts/jobs';

export interface CreateRequest {
  repoUrl?: string;
  branch?: string;
  fixture?: string;
  consentSendToLlm: boolean;
}

export interface AnalysesServiceDeps {
  data: DataLayer;
  queue: Pick<JobQueue, 'enqueue' | 'cancel'>;
  log: Logger;
  fixturesDir: string;
}

export function createAnalysesService(deps: AnalysesServiceDeps) {
  const { data, queue, log } = deps;

  return {
    async create(userId: string, body: CreateRequest, ctx: { idempotencyKey?: string; requestId?: string } = {}) {
      let repository: RepositoryRef;
      let branch: string;
      if (body.fixture) {
        if (!/^[a-z0-9-]+$/.test(body.fixture) || !existsSync(path.join(deps.fixturesDir, body.fixture)))
          throw badRequest('Unknown sample project.');
        repository = { source: 'sample', owner: 'sample', name: body.fixture };
        branch = 'main';
      } else {
        const gh = parseRepoUrl((body.repoUrl ?? '').trim());
        repository = { source: 'github', owner: gh.owner, name: gh.repo };
        branch = body.branch ? parseRefName(body.branch) : '';
      }
      const { analysis, created } = await data.analyses.create({
        userId,
        repository,
        branch,
        idempotencyKey: ctx.idempotencyKey ?? null,
        stages: initialStages(),
      });
      if (created) {
        // The consent record is written before the job can be claimed, so the worker always sees it.
        await data.handle.db
          .update(analyses)
          .set({ llmUsage: { consentSendToLlm: body.consentSendToLlm } })
          .where(and(eq(analyses.id, analysis.id), eq(analyses.userId, userId)));
        await data.auth
          .recordAudit({
            userId,
            eventType: 'analysis.create',
            resourceType: 'analysis',
            resourceId: analysis.id,
            requestId: ctx.requestId,
            metadata: { source: repository.source, consentSendToLlm: body.consentSendToLlm },
          })
          .catch((err: unknown) => log.error({ err }, 'audit write failed'));
      }
      // Re-enqueueing a replayed request is safe: the queue dedupes by analysis id and only a queued row can be claimed.
      if (analysis.status === 'queued') await queue.enqueue({ analysisId: analysis.id, userId }, { idempotencyKey: ctx.idempotencyKey });
      return { id: analysis.id, created, status: analysis.status };
    },

    async list(
      userId: string,
      opts: { limit?: number; cursor?: string; status?: AnalysisRecord['status'] },
    ): Promise<Page<AnalysisRecord>> {
      return data.analyses.listForUser(userId, { limit: opts.limit, cursor: opts.cursor ?? null, status: opts.status });
    },

    async cancel(userId: string, analysisId: string) {
      const d = await data.analyses.getForUser(userId, analysisId);
      if (!d) throw notFound('Analysis');
      if (!TERMINAL_JOB_STATUSES.includes(d.status)) await queue.cancel(analysisId); // authorised above: the row is the caller's
      const job = await data.jobs.get(analysisId);
      return { id: analysisId, status: job?.status ?? d.status, cancelRequested: job?.cancelRequested ?? d.cancelRequested };
    },

    async remove(userId: string, analysisId: string, requestId?: string) {
      const d = await data.analyses.getForUser(userId, analysisId);
      if (!d) throw notFound('Analysis');
      if (!TERMINAL_JOB_STATUSES.includes(d.status)) await queue.cancel(analysisId).catch(() => undefined);
      const ok = await data.analyses.deleteForUser(userId, analysisId);
      if (!ok) throw notFound('Analysis');
      await data.auth
        .recordAudit({ userId, eventType: 'analysis.delete', resourceType: 'analysis', resourceId: analysisId, requestId })
        .catch((err: unknown) => log.error({ err }, 'audit write failed'));
      return { deleted: analysisId };
    },

    /** Job counts by status for /metrics (no user data). */
    async countsByStatus(): Promise<Record<string, number>> {
      const rows = await data.handle.db
        .select({ status: analyses.status, n: sql<number>`count(*)::int` })
        .from(analyses)
        .groupBy(analyses.status);
      return Object.fromEntries(rows.map(r => [r.status, Number(r.n)]));
    },
  };
}

export type AnalysesService = ReturnType<typeof createAnalysesService>;
