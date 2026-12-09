/**
 * The single job-lifecycle implementation used by every queue backend.
 *
 *   claim (atomic, queued -> running; null => skip)
 *     -> heartbeat + cancel-poll timer, timeout timer
 *     -> processor(ctx) with an AbortSignal that fires on cancel / timeout / worker shutdown
 *     -> classify the outcome and write exactly one terminal transition to the store
 *     -> publish a ProgressEvent after every state change
 *
 * Guarantee: runJob never runs the processor unless `store.claim` succeeded, and the store only lets one
 * caller claim a queued job, so two processors never run concurrently for one analysis (unless a previous
 * processor ignored its abort signal past `abortGraceMs`; see the notes).
 */
import type { JobRecord, JobStateStore, ProgressBus } from '../contracts/jobs';
import { abortKindOf, classifyError, JobAbortReason, type AbortKind } from './errors';
import { toProgressEvent } from './progressBus';
import { noopLogger, type JobContext, type JobProcessor, type QueueConfig, type QueueLogger } from './types';

export interface RunJobDeps {
  store: JobStateStore;
  bus: ProgressBus;
  config: Pick<QueueConfig, 'timeoutMs' | 'maxAttempts' | 'heartbeatMs' | 'abortGraceMs'>;
  workerId: string;
  log?: QueueLogger;
  now?: () => Date;
}

export interface RunJobArgs {
  analysisId: string;
  userId: string;
  processor: JobProcessor;
  /** Aborted by the queue: reason must be a JobAbortReason ('cancel' | 'shutdown'). */
  externalSignal?: AbortSignal;
}

export type RunJobOutcome =
  | { kind: 'skipped' }
  | { kind: 'completed' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; code: string; message: string; willRetry: boolean; attempt: number }
  /** The processor finished but the store refused the final transition (job was requeued/cancelled elsewhere). */
  | { kind: 'superseded' };

export async function runJob(deps: RunJobDeps, args: RunJobArgs): Promise<RunJobOutcome> {
  const { store, bus, config, workerId } = deps;
  const log = deps.log ?? noopLogger;
  const now = deps.now ?? ((): Date => new Date());
  const { analysisId, userId } = args;

  const publish = async (rec: JobRecord | null): Promise<void> => {
    if (!rec) return;
    try {
      await bus.publish(toProgressEvent(rec, now));
    } catch (err) {
      // Progress is best-effort: the database already holds the truth and SSE clients re-read it.
      log.warn({ err, analysisId }, 'progress publish failed');
    }
  };

  const claimed = await store.claim(analysisId, workerId);
  if (!claimed) {
    log.debug({ analysisId, workerId }, 'claim refused: job not queued (owned elsewhere or cancelled)');
    return { kind: 'skipped' };
  }
  const attempt = claimed.attempts;
  await publish(claimed);

  const controller = new AbortController();
  const abort = (kind: AbortKind): void => {
    if (!controller.signal.aborted) controller.abort(new JobAbortReason(kind));
  };

  const onExternal = (): void => {
    const r: unknown = args.externalSignal?.reason;
    abort(r instanceof JobAbortReason ? r.kind : 'cancel');
  };
  if (args.externalSignal?.aborted) onExternal();
  else args.externalSignal?.addEventListener('abort', onExternal, { once: true });

  let polling = false;
  const tick = setInterval(() => {
    if (polling) return;
    polling = true;
    void (async (): Promise<void> => {
      try {
        await store.heartbeat(analysisId, workerId);
        if (await store.isCancelRequested(analysisId)) abort('cancel');
      } catch (err) {
        log.warn({ err, analysisId }, 'heartbeat/cancel poll failed');
      } finally {
        polling = false;
      }
    })();
  }, config.heartbeatMs);
  const timeout = setTimeout(() => abort('timeout'), config.timeoutMs);

  const ctx: JobContext = {
    analysisId,
    userId,
    attempt,
    signal: controller.signal,
    report: async stages => {
      const rec = await store.updateProgress(analysisId, stages);
      await publish(rec);
    },
    isCancelRequested: () => store.isCancelRequested(analysisId),
  };

  let thrown: { error: unknown } | null = null;
  const settled = (async (): Promise<void> => {
    try {
      await args.processor(ctx);
    } catch (err) {
      thrown = { error: err };
    }
  })();

  // Wait for the processor; once the signal fires, give it abortGraceMs to wind down, then stop waiting.
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const graceExpired = new Promise<'grace'>(resolve => {
    const arm = (): void => {
      graceTimer = setTimeout(() => resolve('grace'), config.abortGraceMs);
    };
    if (controller.signal.aborted) arm();
    else controller.signal.addEventListener('abort', arm, { once: true });
  });
  const raced = await Promise.race([settled.then(() => 'done' as const), graceExpired]);
  clearTimeout(graceTimer);
  clearInterval(tick);
  clearTimeout(timeout);
  args.externalSignal?.removeEventListener('abort', onExternal);
  if (raced === 'grace') {
    log.warn({ analysisId, graceMs: config.abortGraceMs }, 'processor ignored its abort signal; abandoning it');
  }

  const abortKind = abortKindOf(controller.signal);
  const failure = thrown as { error: unknown } | null;

  try {
    if (abortKind === 'cancel') {
      const rec = await store.markCancelled(analysisId);
      await publish(rec);
      return rec ? { kind: 'cancelled' } : { kind: 'superseded' };
    }

    if (abortKind === 'timeout' || abortKind === 'shutdown') {
      const code = abortKind === 'timeout' ? 'TIMEOUT' : 'SHUTDOWN';
      const message =
        abortKind === 'timeout'
          ? `Job exceeded the ${Math.round(config.timeoutMs / 1000)}s time limit.`
          : 'Worker shut down before the job finished.';
      // Shutdown always releases the job back to the queue; timeout follows the normal retry policy.
      const willRetry = abortKind === 'shutdown' || attempt < config.maxAttempts;
      const rec = await store.fail(analysisId, { code, message }, willRetry);
      await publish(rec);
      return rec ? { kind: 'failed', code, message, willRetry, attempt } : { kind: 'superseded' };
    }

    if (failure) {
      // A cancel request may have raced with an error thrown for another reason: cancel wins.
      if (await store.isCancelRequested(analysisId)) {
        const rec = await store.markCancelled(analysisId);
        await publish(rec);
        return rec ? { kind: 'cancelled' } : { kind: 'superseded' };
      }
      const c = classifyError(failure.error);
      const willRetry = c.retryable && attempt < config.maxAttempts;
      log.warn({ analysisId, attempt, code: c.code, willRetry, err: failure.error }, 'job failed');
      const rec = await store.fail(analysisId, { code: c.code, message: c.message }, willRetry);
      await publish(rec);
      return rec ? { kind: 'failed', code: c.code, message: c.message, willRetry, attempt } : { kind: 'superseded' };
    }

    const rec = await store.complete(analysisId);
    await publish(rec);
    return rec ? { kind: 'completed' } : { kind: 'superseded' };
  } catch (err) {
    // The store itself failed while recording the outcome. The job stays 'running' with a dying heartbeat,
    // so the recovery loop will requeue it. Surface the error to the queue backend.
    log.error({ err, analysisId }, 'could not record job outcome');
    throw err;
  }
}
