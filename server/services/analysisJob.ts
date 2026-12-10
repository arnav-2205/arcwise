/**
 * The analysis job processor: what a worker runs for one queued analysis.
 *
 * Lifecycle (claim, heartbeat, cancel, timeout, retry decisions) belongs to server/queue/runJob.ts. This function:
 *  1. reads the analysis row (repository, branch, LLM consent) with the owner's id,
 *  2. loads the source with the Env limits (always cleaned up),
 *  3. runs the pipeline, reporting stage progress through ctx.report and stopping between stages on ctx.signal,
 *  4. converts known-final failures (limits, invalid source, deterministic bugs) into non-retryable JobErrors,
 *  5. persists everything with one saveAnalysisResults transaction (re-runnable: a retry replaces the previous rows).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { Analysis } from '../../lib/types';
import type { Env } from '../config/env';
import type { DataLayer } from '../db';
import { NullLlm, type Llm } from '../engine/llm';
import { newAnalysis, runPipeline } from '../engine/pipeline';
import { loadFixture, loadGithub, type RepoLimits, type RepoSource } from '../engine/source';
import { AppError } from '../http/errors';
import { JobAbortReason, JobError } from '../queue/errors';
import type { JobContext, JobProcessor } from '../queue/types';
import { loadGraphNodes } from './assembler';
import { readConsent, repoLabel, toResultsInput } from './legacyMap';

export interface AnalysisJobDeps {
  data: DataLayer;
  env: Pick<Env, 'ARCWISE_MAX_FILES' | 'ARCWISE_MAX_REPO_MB' | 'ARCWISE_MAX_FILE_KB' | 'ARCWISE_CLONE_TIMEOUT_SEC'>;
  log: Logger;
  /** The server's model. Used only when the analysis carries the user's consent. */
  llm: Llm;
  fixturesDir: string;
  /** OSV lookups (tests pass an offline fetch). */
  fetchImpl?: typeof fetch;
  /** Test hooks. */
  hooks?: { afterPersist?: (ctx: JobContext) => Promise<void> | void };
}

export const limitsFromEnv = (env: AnalysisJobDeps['env']): RepoLimits => ({
  maxFiles: env.ARCWISE_MAX_FILES,
  maxMb: env.ARCWISE_MAX_REPO_MB,
  maxFileKb: env.ARCWISE_MAX_FILE_KB,
  cloneTimeoutSec: env.ARCWISE_CLONE_TIMEOUT_SEC,
});

const LIMIT_TEXT = /current limit|larger than|more than|too (large|big|many)/i;

/** Maps a pipeline failure onto the retry policy. Unknown errors are returned unchanged (classified as transient). */
export function toJobError(err: unknown): unknown {
  if (err instanceof JobAbortReason || err instanceof JobError) return err;
  if (err instanceof AppError) {
    if (err.status >= 500) return new JobError(err.message, 'UPSTREAM_FAILED', true);
    return new JobError(err.message, LIMIT_TEXT.test(err.message) ? 'LIMIT_EXCEEDED' : 'SOURCE_REJECTED', false);
  }
  // Programming errors are deterministic: retrying would only re-spend time (and possibly LLM budget).
  if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError) {
    return new JobError(`Internal error while analysing: ${err.message}`, 'PIPELINE_ERROR', false);
  }
  return err;
}

/** Coalesces stage updates: at most one progress write in flight, the newest state always wins. */
function stageReporter(ctx: JobContext, a: Analysis, log: Logger) {
  let chain: Promise<void> = Promise.resolve();
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    chain = chain.then(async () => {
      if (!dirty) return;
      dirty = false;
      try {
        await ctx.report(structuredClone(a.stages));
      } catch (err) {
        log.warn({ err, analysisId: a.id }, 'stage progress write failed');
      }
    });
    return chain;
  };
  return {
    schedule(): void {
      dirty = true;
      timer ??= setTimeout(() => void flush(), 100);
    },
    save(): Promise<void> {
      dirty = true;
      return flush();
    },
    flush,
  };
}

/** Graph nodes of the previous completed analysis of the same repository and branch (change detection, summary reuse). */
async function loadPrevious(data: DataLayer, userId: string, repositoryId: string, branch: string, before: Date): Promise<Analysis | null> {
  const prev = await data.analyses.previousCompleted(userId, repositoryId, branch, before);
  if (!prev) return null;
  const { nodes } = await loadGraphNodes(data, prev.id);
  const a = newAnalysis(
    repoLabel(prev.repository),
    prev.branch,
    prev.repository.source === 'sample' ? 'fixture' : 'github',
    userId,
    prev.id,
  );
  a.commit = prev.commitSha ?? '';
  a.createdAt = prev.createdAt.toISOString();
  a.graph = { nodes, edges: [], flows: [] };
  return a;
}

export function createAnalysisProcessor(deps: AnalysisJobDeps): JobProcessor {
  const { data, log } = deps;
  const limits = limitsFromEnv(deps.env);

  return async ctx => {
    const d = await data.analyses.getForUser(ctx.userId, ctx.analysisId);
    if (!d) throw new JobError('The analysis no longer exists.', 'NOT_FOUND', false);
    const consent = readConsent(d.llmUsage);
    // Consent gate: no source goes to a model unless the server has one configured AND the user opted in.
    const llm = consent && deps.llm.available ? deps.llm : new NullLlm();
    const source: Analysis['source'] = d.repository.source === 'sample' ? 'fixture' : 'github';
    const a = newAnalysis(repoLabel(d.repository), d.branch, source, d.userId, d.id);
    a.createdAt = d.createdAt.toISOString();
    const jobLog = log.child({ analysisId: d.id, attempt: ctx.attempt });

    let src: RepoSource | null = null;
    const load = async (): Promise<RepoSource> => {
      if (source === 'fixture') {
        const name = d.repository.name;
        const dir = path.join(deps.fixturesDir, name);
        if (!/^[a-z0-9-]+$/.test(name) || !existsSync(dir)) throw new JobError('Unknown sample project.', 'NOT_FOUND', false);
        src = await loadFixture(dir, limits);
      } else {
        src = await loadGithub(`https://github.com/${d.repository.owner}/${d.repository.name}`, d.branch || undefined, limits, {
          log: jobLog,
        });
      }
      return src;
    };

    const previous = await loadPrevious(data, d.userId, d.repositoryId, d.branch, d.createdAt);
    const reporter = stageReporter(ctx, a, jobLog);
    let run: Awaited<ReturnType<typeof runPipeline>>;
    try {
      run = await runPipeline(a, {
        load,
        save: () => reporter.save(),
        emit: () => reporter.schedule(),
        previous,
        llm,
        fetchImpl: deps.fetchImpl,
        signal: ctx.signal,
      });
    } finally {
      // runPipeline cleans up too; this covers a failure between load() and its own finally. Removal is idempotent.
      const loaded = src as RepoSource | null;
      await loaded?.cleanup().catch((err: unknown) => jobLog.warn({ err }, 'source cleanup failed'));
      await reporter.flush();
    }
    if (ctx.signal.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('aborted');
    if (run.error !== undefined) throw toJobError(run.error);

    // Branch may have been resolved during the clone (default branch); the row keeps what the user asked for.
    const stats = await data.analyses.saveAnalysisResults(d.id, d.userId, toResultsInput(a, run, consent));
    jobLog.info(
      {
        files: stats.files,
        edges: stats.edges,
        findings: stats.findings,
        callSites: stats.callSites,
        contentSkipped: stats.contentSkipped,
      },
      'analysis persisted',
    );
    await deps.hooks?.afterPersist?.(ctx);
  };
}
