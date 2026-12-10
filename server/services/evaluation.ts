/**
 * Quality-gate experiments (replay of a recommendation against the user's own provider account).
 *
 * The statistics come from server/engine/gate (runEvaluation: pre-declared margin, exact/Wilson/bootstrap bounds);
 * `decision === 'validated'` is the ONLY proven state. 'inconclusive' and 'failed' are stored and shown as such.
 * Experiments, per-sample scores (numbers only) and the derived ledger are persisted through data.experiments.
 *
 * Runs are executed in the web process as a background task (not on the durable job queue): see the integration notes.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { CallSite, Recommendation } from '../../lib/types';
import { siteQuality } from '../../lib/savings';
import type { DataLayer, ProviderName } from '../db';
import type { ExperimentOutcome } from '../db/repositories/experiments';
import { analyses, evaluationExperiments, llmCallSites, recommendations, repositories } from '../db/schema';
import { unseal, type Sealed } from '../engine/gate/crypto';
import { runEvaluation, toLegacyReport } from '../engine/gate/evaluate';
import { estimateReplayCost, httpCaller, MIN_INPUTS, replayProvider, syntheticInputs, TARGET_INPUTS } from '../engine/gate/replay';
import type { ModelCaller, ReplayInput } from '../engine/gate/replay';
import type { Assertion } from '../engine/gate/scoring';
import type { Llm } from '../engine/llm';
import { redactSecrets } from '../engine/risk/rules';
import { badRequest, conflict, notFound, unprocessable } from '../http/errors';
import { assembleAnalysis } from './assembler';
import { isRecord, readConsent, repoLabel } from './legacyMap';

export type CallerFactory = (provider: ProviderName, key: string) => ModelCaller;

export interface EvaluationServiceDeps {
  data: DataLayer;
  log: Logger;
  llm: Llm;
  callerFactory?: CallerFactory;
}

export interface StartInput {
  inputs?: string;
  synthetic: boolean;
  key?: string;
  delta?: number;
  alpha: number;
  repeats: number;
  temperature: number;
  seed: number;
  assertions?: Assertion[];
  confirmedCostUsd: number;
}

export interface ReplayProgress {
  recId: string;
  done: number;
  total: number;
}

function parseInputs(text: string): ReplayInput[] {
  return text
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 1000)
    .map((l, i) => {
      let j: unknown;
      try {
        j = JSON.parse(l);
      } catch {
        throw badRequest(`Line ${i + 1} is not JSON with an "input" field.`);
      }
      const rec = isRecord(j) ? j : null;
      const input = typeof j === 'string' ? j : (rec?.input ?? rec?.prompt ?? rec?.text);
      if (typeof input !== 'string') throw badRequest(`Line ${i + 1} is not JSON with an "input" field.`);
      const label = rec ? (rec.label ?? rec.expected) : undefined;
      return { input: redactSecrets(input), ...(typeof label === 'string' ? { label } : {}) };
    });
}

export function createEvaluationService(deps: EvaluationServiceDeps) {
  const { data, log } = deps;
  const callerFactory: CallerFactory = deps.callerFactory ?? ((provider, key) => httpCaller(provider, key));
  /** Live replay progress per analysis (in-process; carried on the legacy SSE stream). */
  const progress = new Map<string, ReplayProgress>();
  const running = new Set<Promise<void>>();

  async function locate(userId: string, analysisId: string, recId: string) {
    const asm = await assembleAnalysis(data, userId, analysisId);
    if (!asm) throw notFound('Analysis');
    const rec = asm.analysis.recommendations.find(r => r.id === recId);
    const site = rec && asm.analysis.callSites.find(s => s.id === rec.siteId);
    if (!rec || !site) throw notFound('Recommendation');
    return { asm, rec, site };
  }

  async function setRecStatus(
    analysisId: string,
    recId: string,
    status: 'estimated' | 'testing' | 'validated' | 'inconclusive' | 'failed',
  ) {
    await data.handle.db
      .update(recommendations)
      .set({ status })
      .where(and(eq(recommendations.id, recId), eq(recommendations.analysisId, analysisId)));
  }

  /** Recomputes the stored call-site quality after a recommendation changed state. */
  async function refreshSiteQuality(userId: string, analysisId: string, siteId: string) {
    const asm = await assembleAnalysis(data, userId, analysisId);
    const site = asm?.analysis.callSites.find(s => s.id === siteId);
    const rowId = asm?.index.siteRowIds.get(siteId);
    if (!asm || !site || !rowId) return;
    await data.handle.db
      .update(llmCallSites)
      .set({ quality: siteQuality(site, asm.analysis.recommendations) })
      .where(and(eq(llmCallSites.id, rowId), eq(llmCallSites.analysisId, analysisId)));
  }

  async function appendWarning(userId: string, analysisId: string, message: string) {
    await data.handle.db
      .update(analyses)
      .set({ warnings: sql`coalesce(${analyses.warnings}, '[]'::jsonb) || ${JSON.stringify([message])}::jsonb` })
      .where(and(eq(analyses.id, analysisId), eq(analyses.userId, userId)));
  }

  const svc = {
    progress,

    async estimate(userId: string, analysisId: string, recId: string, n?: number) {
      const { rec, site } = await locate(userId, analysisId, recId);
      const count = Math.max(MIN_INPUTS, Math.min(1000, n ?? TARGET_INPUTS));
      const provider = replayProvider(site);
      return { n: count, costUsd: estimateReplayCost(site, rec, count), provider, replayable: rec.replayable && !!provider };
    },

    async start(userId: string, analysisId: string, recId: string, body: StartInput): Promise<{ experimentId: string }> {
      const { asm, rec, site } = await locate(userId, analysisId, recId);
      const provider = replayProvider(site);
      if (!rec.replayable || !provider)
        throw unprocessable(
          'This change cannot be replayed automatically. Validate it with real usage data after shipping it behind a flag.',
        );
      if (rec.status === 'testing') throw conflict('A replay is already running for this recommendation.');
      const sealed = body.key ? null : await data.userData.getSealedKey(userId, provider);
      let key = body.key?.trim() || null;
      if (!key && sealed) {
        try {
          key = unseal(sealed as Sealed);
        } catch {
          throw badRequest('The saved provider key cannot be decrypted with the current server key. Enter it again.');
        }
      }
      if (!key) throw badRequest(`Add your ${provider === 'openai' ? 'OpenAI' : 'Anthropic'} API key. Replays run on your own account.`);
      const inputs = body.inputs ? parseInputs(body.inputs) : [];
      const consent = readConsent(asm.index.detail.llmUsage);
      const serverLlm = consent && deps.llm.available ? deps.llm : null;
      if (!inputs.length && !serverLlm)
        throw badRequest(
          'Synthetic inputs need the AI provider enabled for this analysis (server key plus your consent). Upload a JSONL file of real inputs instead.',
        );
      if (inputs.length && inputs.length < MIN_INPUTS)
        throw badRequest(`At least ${MIN_INPUTS} inputs are needed; ${TARGET_INPUTS} is better.`);
      const settings = await data.userData.getSettings(userId);
      const delta = body.delta ?? settings.defaultDelta;
      const inputsSource = inputs.length ? ('uploaded' as const) : ('synthetic' as const);
      const exp = await data.experiments.create(userId, rec.id, {
        inputsSource,
        nSubmitted: inputs.length || TARGET_INPUTS,
        config: {
          delta,
          alpha: body.alpha,
          repeats: body.repeats,
          temperature: body.temperature,
          seed: body.seed,
          assertions: body.assertions ?? [],
          confirmedCostUsd: body.confirmedCostUsd,
        },
      });
      if (!exp) throw notFound('Recommendation');
      await data.experiments.markRunning(userId, exp.id);
      const previousStatus = rec.status;
      await setRecStatus(analysisId, rec.id, 'testing');
      await refreshSiteQuality(userId, analysisId, site.id);

      const task = svc.execute({
        userId,
        analysisId,
        experimentId: exp.id,
        rec,
        site,
        provider,
        key,
        inputs,
        inputsSource,
        delta,
        body,
        judge: serverLlm,
        previousStatus,
      });
      running.add(task);
      void task.finally(() => running.delete(task));
      return { experimentId: exp.id };
    },

    async execute(job: {
      userId: string;
      analysisId: string;
      experimentId: string;
      rec: Recommendation;
      site: CallSite;
      provider: ProviderName;
      key: string;
      inputs: ReplayInput[];
      inputsSource: 'uploaded' | 'synthetic';
      delta: number;
      body: StartInput;
      judge: Llm | null;
      previousStatus: Recommendation['status'];
    }): Promise<void> {
      const { userId, analysisId, experimentId, rec, site } = job;
      const usage = { inputTokens: 0, outputTokens: 0 };
      try {
        let inputs = job.inputs;
        if (!inputs.length && job.judge) inputs = await syntheticInputs(job.judge, usage, site);
        const run = await runEvaluation({
          site,
          rec,
          inputs,
          inputsSource: job.inputsSource,
          caller: callerFactory(job.provider, job.key),
          deltaMargin: job.delta,
          alpha: job.body.alpha,
          seed: job.body.seed,
          temperature: job.body.temperature,
          repeats: job.body.repeats,
          assertions: job.body.assertions,
          judge: job.judge ?? undefined,
          judgeUsage: usage,
          confirmedCostUsd: job.body.confirmedCostUsd,
          onProgress: (done, total) => progress.set(analysisId, { recId: rec.id, done, total }),
        });
        const report = { ...toLegacyReport(run, site, rec), id: experimentId };
        const s = run.summary;
        const outcome: ExperimentOutcome = {
          decision: s.decision,
          reason: s.reason,
          method: s.method,
          nUsable: s.nUsable,
          minN: s.minN,
          meanDiff: s.meanDiff,
          ciLow: s.ciLow,
          ciHigh: s.ciHigh,
          deltaMargin: s.deltaMargin,
          alpha: s.alpha,
          seed: s.seed,
          baselineMean: s.baselineMean,
          candidateMean: s.candidateMean,
          latency: s.latencyMs,
          cost: s.costUsd,
          details: {
            report,
            metric: s.metric,
            metricDescription: s.metricDescription,
            baselineModel: s.baselineModel,
            candidateModel: s.candidateModel,
            temperature: s.temperature,
            temperatureApplied: s.temperatureApplied,
            repeats: s.repeats,
            errorRate: s.errorRate,
            warnings: s.warnings,
            judgeUsage: usage,
          },
        };
        const samples = run.rows.map(r => ({
          baselineScore: r.baselineScore,
          candidateScore: r.candidateScore,
          baselineLatencyMs: r.baselineLatencyMs,
          candidateLatencyMs: r.candidateLatencyMs,
          baselineCostUsd: r.baselineCostUsd,
          candidateCostUsd: r.candidateCostUsd,
        }));
        // Stores the outcome and samples and mirrors the decision onto the recommendation, in one transaction.
        await data.experiments.complete(userId, experimentId, outcome, samples);
        log.info({ analysisId, experimentId, decision: s.decision, nUsable: s.nUsable }, 'evaluation finished');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn({ err: message, analysisId, experimentId }, 'evaluation failed');
        await data.experiments.fail(userId, experimentId, message.slice(0, 500)).catch(() => null);
        await setRecStatus(
          analysisId,
          rec.id,
          job.previousStatus === 'proven'
            ? 'validated'
            : job.previousStatus === 'atrisk'
              ? 'failed'
              : job.previousStatus === 'inconclusive'
                ? 'inconclusive'
                : 'estimated',
        ).catch(() => undefined);
        await appendWarning(userId, analysisId, `Validation of "${rec.title}" stopped: ${message}`).catch(() => undefined);
      } finally {
        progress.delete(analysisId);
        await refreshSiteQuality(userId, analysisId, site.id).catch(() => undefined);
      }
    },

    /** Public share link: the report and the recommendation title only, never source code. */
    async report(experimentId: string) {
      if (!/^[0-9a-f-]{36}$/i.test(experimentId)) return null;
      const [row] = await data.handle.db
        .select({
          details: evaluationExperiments.details,
          title: recommendations.title,
          candidate: recommendations.candidate,
          callSiteId: recommendations.callSiteId,
          analysisId: recommendations.analysisId,
          pricing: analyses.pricingSnapshot,
          repositoryId: analyses.repositoryId,
        })
        .from(evaluationExperiments)
        .innerJoin(recommendations, eq(recommendations.id, evaluationExperiments.recommendationId))
        .innerJoin(analyses, eq(analyses.id, recommendations.analysisId))
        .where(and(eq(evaluationExperiments.id, experimentId), inArray(evaluationExperiments.status, ['completed'])))
        .limit(1);
      const rep = row && isRecord(row.details) ? row.details.report : null;
      if (!row || !isRecord(rep)) return null;
      const [site] = await data.handle.db
        .select({ callsPerMonth: llmCallSites.callsPerMonth })
        .from(llmCallSites)
        .where(eq(llmCallSites.id, row.callSiteId))
        .limit(1);
      const [repoRow] = await data.handle.db
        .select({ source: repositories.source, owner: repositories.owner, name: repositories.name })
        .from(repositories)
        .where(eq(repositories.id, row.repositoryId))
        .limit(1);
      return {
        report: { ...rep, id: experimentId },
        repo: repoRow ? repoLabel(repoRow) : null,
        title: row.title,
        usesShorterPrompt: isRecord(row.candidate) && typeof row.candidate.systemPrompt === 'string',
        callsPerMonth: site?.callsPerMonth ?? null,
        pricingAsOf: isRecord(row.pricing) && typeof row.pricing.asOf === 'string' ? row.pricing.asOf : null,
      };
    },

    /** Waits for in-flight runs (shutdown). */
    async drain(): Promise<void> {
      await Promise.allSettled([...running]);
    },
  };
  return svc;
}

export type EvaluationService = ReturnType<typeof createEvaluationService>;

/** Embedded mode only: runs interrupted by a restart are marked failed (they were in this process). */
export async function failInterruptedEvaluations(data: DataLayer): Promise<number> {
  const rows = await data.handle.db
    .update(evaluationExperiments)
    .set({ status: 'failed', errorMessage: 'Interrupted by a server restart. Run it again.', finishedAt: new Date() })
    .where(inArray(evaluationExperiments.status, ['queued', 'running']))
    .returning({ recommendationId: evaluationExperiments.recommendationId });
  const recIds = [...new Set(rows.map(r => r.recommendationId))];
  if (recIds.length)
    await data.handle.db
      .update(recommendations)
      .set({ status: 'estimated' })
      .where(and(inArray(recommendations.id, recIds), eq(recommendations.status, 'testing')));
  return rows.length;
}
