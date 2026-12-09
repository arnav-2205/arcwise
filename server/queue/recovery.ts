/**
 * Crash recovery. A worker that dies leaves its job 'running' with a heartbeat that stops advancing.
 * recoverStaleJobs flips such jobs back to 'queued' in the store (atomic, conditional) and re-enqueues them.
 */
import type { JobStateStore, ProgressBus } from '../contracts/jobs';
import { toProgressEvent } from './progressBus';
import { noopLogger, type JobQueue, type QueueLogger } from './types';

export interface RecoverOptions {
  store: JobStateStore;
  queue: Pick<JobQueue, 'enqueue'>;
  staleAfterMs: number;
  log?: QueueLogger;
  /** When given, a progress event is published for each requeued job. */
  bus?: ProgressBus;
}

export interface RecoveryResult {
  requeued: string[];
  failed: string[];
}

export async function recoverStaleJobs(opts: RecoverOptions): Promise<RecoveryResult> {
  const log = opts.log ?? noopLogger;
  const result: RecoveryResult = { requeued: [], failed: [] };
  const stale = await opts.store.findStale(opts.staleAfterMs);
  for (const job of stale) {
    try {
      // null => another recoverer or the (slow, not dead) worker finished first: nothing to do.
      const rec = await opts.store.requeueStale(job.id);
      if (!rec) continue;
      // Publish before enqueue so subscribers see 'queued' before the worker's 'running'.
      if (opts.bus) await opts.bus.publish(toProgressEvent(rec));
      await opts.queue.enqueue({ analysisId: rec.id, userId: rec.userId });
      result.requeued.push(rec.id);
      log.warn({ analysisId: rec.id, workerId: job.workerId, attempts: job.attempts }, 'requeued stale job');
    } catch (err) {
      result.failed.push(job.id);
      log.error({ err, analysisId: job.id }, 'stale job recovery failed');
    }
  }
  return result;
}

export interface RecoveryLoopOptions extends RecoverOptions {
  intervalMs: number;
}

export interface RecoveryLoop {
  /** Stops the timer and waits for an in-flight sweep to finish. */
  stop(): Promise<void>;
}

export function startRecoveryLoop(opts: RecoveryLoopOptions): RecoveryLoop {
  const log = opts.log ?? noopLogger;
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  const sweep = (): void => {
    if (inFlight || stopped) return;
    inFlight = recoverStaleJobs(opts)
      .then(() => undefined)
      .catch((err: unknown) => log.error({ err }, 'recovery sweep failed'))
      .finally(() => {
        inFlight = null;
      });
  };
  sweep(); // also covers "this process just started after a crash"
  const timer = setInterval(sweep, opts.intervalMs);
  return {
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
