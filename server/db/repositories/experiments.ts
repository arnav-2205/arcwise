/**
 * Evaluation experiments and per-sample scores. Samples hold numbers only; input text is never persisted.
 * The verified-savings ledger is a SELECT over validated experiments (no separate table).
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../client';
import { analyses, evaluationExperiments, evaluationSamples, recommendations, repositories } from '../schema';
import { chunkRows, pgErrorCode, type Clock } from '../util';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './analyses';

export type ExperimentRecord = typeof evaluationExperiments.$inferSelect;
export type SampleRecord = Omit<typeof evaluationSamples.$inferSelect, 'experimentId'>;

export interface CreateExperimentInput {
  inputsSource: string;
  nSubmitted: number;
  config?: unknown;
}

/** Result of a finished run. Mirrors server/contracts/evaluation.ts EvaluationSummary, flattened to columns. */
export interface ExperimentOutcome {
  decision: 'validated' | 'inconclusive' | 'failed';
  reason: string;
  method: string;
  nUsable: number;
  minN: number;
  meanDiff: number;
  ciLow: number;
  ciHigh: number;
  deltaMargin: number;
  alpha: number;
  seed: number;
  baselineMean: number;
  candidateMean: number;
  latency: unknown;
  cost: unknown;
  /** Redacted + truncated examples only. */
  details?: unknown;
}

export interface SampleInput {
  baselineScore: number | null;
  candidateScore: number | null;
  baselineLatencyMs?: number | null;
  candidateLatencyMs?: number | null;
  baselineCostUsd?: number | null;
  candidateCostUsd?: number | null;
}

export interface LedgerEntry {
  experimentId: string;
  recommendationId: string;
  analysisId: string;
  repository: string;
  title: string;
  savingLowUsd: number | null;
  savingHighUsd: number | null;
  meanDiff: number | null;
  ciLow: number | null;
  nUsable: number | null;
  deltaMargin: number | null;
  validatedAt: Date | null;
}

export interface ExperimentsRepository {
  /** Null when the recommendation does not belong to the user. */
  create(userId: string, recommendationId: string, input: CreateExperimentInput): Promise<ExperimentRecord | null>;
  markRunning(userId: string, experimentId: string): Promise<ExperimentRecord | null>;
  /** Stores the outcome + samples and mirrors the decision on the recommendation, in one transaction. Null if not the user's / already finished. */
  complete(userId: string, experimentId: string, outcome: ExperimentOutcome, samples: SampleInput[]): Promise<ExperimentRecord | null>;
  fail(userId: string, experimentId: string, message: string): Promise<ExperimentRecord | null>;
  get(userId: string, experimentId: string): Promise<ExperimentRecord | null>;
  listForRecommendation(userId: string, recommendationId: string, limit?: number): Promise<ExperimentRecord[]>;
  listSamples(userId: string, experimentId: string): Promise<SampleRecord[]>;
  /** Validated experiments only, newest first. */
  verifiedSavingsLedger(userId: string, limit?: number): Promise<LedgerEntry[]>;
}

export function createExperimentsRepository(db: Db, clock: Clock = () => new Date()): ExperimentsRepository {
  const pageSize = (n?: number) => Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(n ?? DEFAULT_PAGE_SIZE)));

  return {
    async create(userId, recommendationId, input) {
      const owned = sql`(SELECT r.id FROM recommendations r JOIN analyses a ON a.id = r.analysis_id WHERE r.id = ${recommendationId} AND a.user_id = ${userId})`;
      try {
        const rows = await db
          .insert(evaluationExperiments)
          .values({
            recommendationId: owned as unknown as string,
            userId,
            inputsSource: input.inputsSource,
            nSubmitted: input.nSubmitted,
            config: input.config ?? null,
            createdAt: clock(),
          })
          .returning();
        return rows[0] ?? null;
      } catch (err) {
        if (pgErrorCode(err) === '23502') return null;
        throw err;
      }
    },

    async markRunning(userId, experimentId) {
      const rows = await db
        .update(evaluationExperiments)
        .set({ status: 'running' })
        .where(
          and(
            eq(evaluationExperiments.id, experimentId),
            eq(evaluationExperiments.userId, userId),
            eq(evaluationExperiments.status, 'queued'),
          ),
        )
        .returning();
      return rows[0] ?? null;
    },

    async complete(userId, experimentId, o, samples) {
      return db.transaction(async tx => {
        const rows = await tx
          .update(evaluationExperiments)
          .set({
            status: 'completed',
            decision: o.decision,
            reason: o.reason,
            method: o.method,
            nUsable: o.nUsable,
            minN: o.minN,
            meanDiff: o.meanDiff,
            ciLow: o.ciLow,
            ciHigh: o.ciHigh,
            deltaMargin: o.deltaMargin,
            alpha: o.alpha,
            seed: o.seed,
            baselineMean: o.baselineMean,
            candidateMean: o.candidateMean,
            latency: o.latency,
            cost: o.cost,
            details: o.details ?? null,
            finishedAt: clock(),
          })
          .where(
            and(
              eq(evaluationExperiments.id, experimentId),
              eq(evaluationExperiments.userId, userId),
              inArray(evaluationExperiments.status, ['queued', 'running']),
            ),
          )
          .returning();
        const exp = rows[0];
        if (!exp) return null;
        const sampleRows = samples.map((s, idx) => ({
          experimentId,
          idx,
          baselineScore: s.baselineScore,
          candidateScore: s.candidateScore,
          baselineLatencyMs: s.baselineLatencyMs ?? null,
          candidateLatencyMs: s.candidateLatencyMs ?? null,
          baselineCostUsd: s.baselineCostUsd ?? null,
          candidateCostUsd: s.candidateCostUsd ?? null,
        }));
        for (const chunk of chunkRows(sampleRows, 8)) await tx.insert(evaluationSamples).values(chunk);
        await tx.update(recommendations).set({ status: o.decision }).where(eq(recommendations.id, exp.recommendationId));
        return exp;
      });
    },

    async fail(userId, experimentId, message) {
      const rows = await db
        .update(evaluationExperiments)
        .set({ status: 'failed', errorMessage: message, finishedAt: clock() })
        .where(
          and(
            eq(evaluationExperiments.id, experimentId),
            eq(evaluationExperiments.userId, userId),
            inArray(evaluationExperiments.status, ['queued', 'running']),
          ),
        )
        .returning();
      return rows[0] ?? null;
    },

    async get(userId, experimentId) {
      const [row] = await db
        .select()
        .from(evaluationExperiments)
        .where(and(eq(evaluationExperiments.id, experimentId), eq(evaluationExperiments.userId, userId)))
        .limit(1);
      return row ?? null;
    },

    listForRecommendation(userId, recommendationId, limit) {
      return db
        .select()
        .from(evaluationExperiments)
        .where(and(eq(evaluationExperiments.recommendationId, recommendationId), eq(evaluationExperiments.userId, userId)))
        .orderBy(desc(evaluationExperiments.createdAt), desc(evaluationExperiments.id))
        .limit(pageSize(limit));
    },

    async listSamples(userId, experimentId) {
      const rows = await db
        .select({
          idx: evaluationSamples.idx,
          baselineScore: evaluationSamples.baselineScore,
          candidateScore: evaluationSamples.candidateScore,
          baselineLatencyMs: evaluationSamples.baselineLatencyMs,
          candidateLatencyMs: evaluationSamples.candidateLatencyMs,
          baselineCostUsd: evaluationSamples.baselineCostUsd,
          candidateCostUsd: evaluationSamples.candidateCostUsd,
        })
        .from(evaluationSamples)
        .innerJoin(evaluationExperiments, eq(evaluationExperiments.id, evaluationSamples.experimentId))
        .where(and(eq(evaluationSamples.experimentId, experimentId), eq(evaluationExperiments.userId, userId)))
        .orderBy(asc(evaluationSamples.idx));
      return rows;
    },

    async verifiedSavingsLedger(userId, limit) {
      const rows = await db
        .select({
          experimentId: evaluationExperiments.id,
          recommendationId: recommendations.id,
          analysisId: analyses.id,
          owner: repositories.owner,
          name: repositories.name,
          title: recommendations.title,
          savingLowUsd: recommendations.savingLow,
          savingHighUsd: recommendations.savingHigh,
          meanDiff: evaluationExperiments.meanDiff,
          ciLow: evaluationExperiments.ciLow,
          nUsable: evaluationExperiments.nUsable,
          deltaMargin: evaluationExperiments.deltaMargin,
          validatedAt: evaluationExperiments.finishedAt,
        })
        .from(evaluationExperiments)
        .innerJoin(recommendations, eq(recommendations.id, evaluationExperiments.recommendationId))
        .innerJoin(analyses, eq(analyses.id, recommendations.analysisId))
        .innerJoin(repositories, eq(repositories.id, analyses.repositoryId))
        .where(and(eq(evaluationExperiments.userId, userId), eq(evaluationExperiments.decision, 'validated')))
        .orderBy(desc(evaluationExperiments.createdAt), desc(evaluationExperiments.id))
        .limit(pageSize(limit));
      return rows.map(({ owner, name, ...r }) => ({ ...r, repository: `${owner}/${name}` }));
    },
  };
}
