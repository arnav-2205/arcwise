/**
 * Queue-layer types. The database (JobStateStore) owns job state; a JobQueue is only transport + scheduling.
 */
import type { Stage } from '../../lib/types';
import type { Env } from '../config/env';

/** Minimal structured-logger surface. A pino Logger satisfies it. */
export interface QueueLogger {
  debug(obj: Record<string, unknown>, msg?: string): void;
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export const noopLogger: QueueLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Lower number = runs first (BullMQ convention). Jobs without a priority get DEFAULT_PRIORITY. */
export const DEFAULT_PRIORITY = 10;

export interface EnqueueJob {
  analysisId: string;
  userId: string;
  priority?: number;
}

export interface EnqueueOptions {
  /** Two enqueues with the same key are the same logical request; the second is reported as deduped. */
  idempotencyKey?: string;
}

export interface EnqueueResult {
  /** true when a job for this analysis (or this idempotency key) is already queued/running/waiting for retry. */
  deduped: boolean;
}

export interface JobContext {
  analysisId: string;
  userId: string;
  /** 1-based attempt number (the store's `attempts` after the claim). */
  attempt: number;
  /** Aborts on cancel, timeout or worker shutdown. Processors MUST honour it. */
  signal: AbortSignal;
  /** Persists the stages through the store (bumping seq) AND publishes a ProgressEvent. */
  report(stages: Stage[]): Promise<void>;
  isCancelRequested(): Promise<boolean>;
}

/** Must be re-runnable: it may be invoked again for the same analysis id after a failure or a crash. */
export type JobProcessor = (ctx: JobContext) => Promise<void>;

export interface JobQueue {
  enqueue(job: EnqueueJob, opts?: EnqueueOptions): Promise<EnqueueResult>;
  /** Marks the job cancel-requested in the store, removes it if queued, aborts it if running. Idempotent. */
  cancel(analysisId: string): Promise<void>;
  /** Begin processing. Resolves once the queue is accepting work (it does not wait for jobs to finish). */
  start(processor: JobProcessor): Promise<void>;
  /** Graceful: stop taking jobs, wait for in-flight work up to the close deadline, then abort and release. */
  close(): Promise<void>;
}

export interface DeadLetterRecord {
  analysisId: string;
  userId: string;
  lastError: { code: string; message: string };
  attempts: number;
  failedAt: string; // ISO
}

export interface QueueConfig {
  concurrency: number;
  timeoutMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  /** 0 = no jitter (exact formula). 0.2 = delay multiplied by a random factor in [0.8, 1]. */
  backoffJitter: number;
  heartbeatMs: number;
  staleAfterMs: number;
  /** How long close() waits for in-flight jobs before aborting them. */
  closeDeadlineMs: number;
  /** After aborting, how long runJob waits for the processor to settle before giving up on it. */
  abortGraceMs: number;
}

export function queueConfigFromEnv(
  env: Pick<
    Env,
    'WORKER_CONCURRENCY' | 'JOB_TIMEOUT_MIN' | 'JOB_MAX_ATTEMPTS' | 'JOB_BACKOFF_BASE_MS' | 'JOB_HEARTBEAT_MS' | 'JOB_STALE_AFTER_MS'
  >,
  overrides: Partial<QueueConfig> = {},
): QueueConfig {
  return {
    concurrency: env.WORKER_CONCURRENCY,
    timeoutMs: env.JOB_TIMEOUT_MIN * 60_000,
    maxAttempts: env.JOB_MAX_ATTEMPTS,
    backoffBaseMs: env.JOB_BACKOFF_BASE_MS,
    backoffJitter: 0,
    heartbeatMs: env.JOB_HEARTBEAT_MS,
    staleAfterMs: env.JOB_STALE_AFTER_MS,
    closeDeadlineMs: 30_000,
    abortGraceMs: 10_000,
    ...overrides,
  };
}

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };
