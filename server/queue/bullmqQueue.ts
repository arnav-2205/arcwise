/**
 * BullMQ adapter. Redis is transport + scheduling only; every state transition goes through runJob and the
 * JobStateStore, so flushing Redis can lose queued *messages* but never job state or results (recovery.ts
 * re-enqueues from the database).
 *
 * Mapping to BullMQ:
 *   jobId = analysisId (BullMQ ignores a second add with the same id => dedupe)
 *   attempts = JOB_MAX_ATTEMPTS, backoff 'custom' => worker settings.backoffStrategy => backoffDelayMs()
 *   runJob outcome failed+willRetry  -> throw (BullMQ schedules the retry)
 *   runJob outcome failed, final     -> throw UnrecoverableError (BullMQ does not retry) + dead-letter queue
 *   cancel -> DB flag + `arcwise:cancel` pub/sub so the worker holding the job aborts immediately
 */
import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { JobStateStore, ProgressBus } from '../contracts/jobs';
import { backoffDelayMs } from './backoff';
import { recordCancel } from './cancel';
import { JobAbortReason } from './errors';
import { runJob } from './runJob';
import type { RedisRole } from './redis';
import {
  DEFAULT_PRIORITY,
  noopLogger,
  type DeadLetterRecord,
  type EnqueueJob,
  type EnqueueOptions,
  type EnqueueResult,
  type JobProcessor,
  type JobQueue,
  type QueueConfig,
  type QueueLogger,
} from './types';

export const ANALYSIS_QUEUE = 'arcwise-analysis';
export const DEAD_LETTER_QUEUE = 'arcwise-analysis-dead';
export const CANCEL_CHANNEL = 'arcwise:cancel';
const IDEMPOTENCY_PREFIX = 'arcwise:idem:';
const IDEMPOTENCY_TTL_SEC = 24 * 3600;

export interface AnalysisJobData {
  analysisId: string;
  userId: string;
}

export interface BullMqQueueOptions {
  store: JobStateStore;
  bus: ProgressBus;
  config: QueueConfig;
  /** Build a NEW ioredis connection for the role. The queue quits every connection it creates on close(). */
  createConnection: (role: RedisRole) => Redis;
  log?: QueueLogger;
  workerId?: string;
  now?: () => Date;
  random?: () => number;
  /** Redis lock lifetime; BullMQ renews it every half period while the event loop is healthy. */
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  maxStalledCount?: number;
  removeOnComplete?: { age: number; count: number };
  removeOnFail?: { age: number; count: number };
}

const DEFAULTS = {
  lockDurationMs: 60_000,
  stalledIntervalMs: 30_000,
  maxStalledCount: 2,
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
};

function parseCancelMessage(message: string): string | null {
  try {
    const v: unknown = JSON.parse(message);
    if (typeof v === 'object' && v !== null && typeof (v as { analysisId?: unknown }).analysisId === 'string') {
      return (v as { analysisId: string }).analysisId;
    }
  } catch {
    // Not JSON: fall through and treat as malformed (logged by the caller).
  }
  return null;
}

export class BullMqQueue implements JobQueue {
  private readonly log: QueueLogger;
  private readonly workerId: string;
  private readonly producer: Redis;
  private readonly publisher: Redis;
  private readonly owned: Redis[] = [];
  private queue: Queue<AnalysisJobData> | null = null;
  private deadQueue: Queue<DeadLetterRecord> | null = null;
  private worker: Worker<AnalysisJobData> | null = null;
  private subscriber: Redis | null = null;
  private readonly controllers = new Map<string, AbortController>();
  private closing = false;

  constructor(private readonly opts: BullMqQueueOptions) {
    this.log = opts.log ?? noopLogger;
    this.workerId = opts.workerId ?? `bull-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    this.producer = this.own(opts.createConnection('producer'));
    this.publisher = this.own(opts.createConnection('publisher'));
  }

  private own(c: Redis): Redis {
    this.owned.push(c);
    return c;
  }

  private jobOptions(): { removeOnComplete: { age: number; count: number }; removeOnFail: { age: number; count: number } } {
    return {
      removeOnComplete: this.opts.removeOnComplete ?? DEFAULTS.removeOnComplete,
      removeOnFail: this.opts.removeOnFail ?? DEFAULTS.removeOnFail,
    };
  }

  private getQueue(): Queue<AnalysisJobData> {
    this.queue ??= new Queue<AnalysisJobData>(ANALYSIS_QUEUE, { connection: this.producer });
    return this.queue;
  }

  private getDeadQueue(): Queue<DeadLetterRecord> {
    this.deadQueue ??= new Queue<DeadLetterRecord>(DEAD_LETTER_QUEUE, {
      connection: this.producer,
      // Dead letters are kept until an operator removes them.
      defaultJobOptions: { removeOnComplete: false, removeOnFail: false },
    });
    return this.deadQueue;
  }

  async enqueue(job: EnqueueJob, o: EnqueueOptions = {}): Promise<EnqueueResult> {
    if (this.closing) throw new Error('queue is closed');
    const queue = this.getQueue();
    if (o.idempotencyKey) {
      const fresh = await this.producer.set(`${IDEMPOTENCY_PREFIX}${o.idempotencyKey}`, job.analysisId, 'EX', IDEMPOTENCY_TTL_SEC, 'NX');
      if (fresh === null) return { deduped: true };
    }
    // A retained finished job would make BullMQ ignore a legitimate re-run (e.g. recovery): drop it first.
    const existing = await queue.getJob(job.analysisId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') await existing.remove();
      else return { deduped: true };
    }
    await queue.add(
      'analyze',
      { analysisId: job.analysisId, userId: job.userId },
      {
        jobId: job.analysisId,
        attempts: this.opts.config.maxAttempts,
        backoff: { type: 'custom' },
        priority: job.priority ?? DEFAULT_PRIORITY,
        ...this.jobOptions(),
      },
    );
    return { deduped: false };
  }

  async cancel(analysisId: string): Promise<void> {
    const rec = await recordCancel(this.opts.store, this.opts.bus, analysisId, this.log);
    if (!rec) return;
    // Queued / delayed in Redis: remove so it is never picked up (the DB row is already 'cancelled').
    if (rec.status === 'cancelled') {
      try {
        const existing = await this.getQueue().getJob(analysisId);
        if (existing) await existing.remove();
      } catch (err) {
        // Active jobs are locked and cannot be removed; the abort message below handles those.
        this.log.debug({ err, analysisId }, 'could not remove cancelled job from redis');
      }
    }
    // Wake the worker that holds the job (possibly in another process) so it aborts now, not at the next poll.
    await this.publisher.publish(CANCEL_CHANNEL, JSON.stringify({ analysisId }));
    // Same-process worker: the subscriber is a different connection, so also abort directly.
    this.controllers.get(analysisId)?.abort(new JobAbortReason('cancel'));
  }

  async start(processor: JobProcessor): Promise<void> {
    if (this.worker) throw new Error('queue already started');
    const { config } = this.opts;

    const subscriber = this.own(this.opts.createConnection('subscriber'));
    this.subscriber = subscriber;
    subscriber.on('message', (channel: string, message: string) => {
      if (channel !== CANCEL_CHANNEL) return;
      const id = parseCancelMessage(message);
      if (!id) {
        this.log.warn({ channel }, 'dropping malformed cancel message');
        return;
      }
      this.controllers.get(id)?.abort(new JobAbortReason('cancel'));
    });
    await subscriber.subscribe(CANCEL_CHANNEL);

    this.worker = new Worker<AnalysisJobData>(ANALYSIS_QUEUE, job => this.handle(job, processor), {
      connection: this.own(this.opts.createConnection('worker')),
      concurrency: config.concurrency,
      lockDuration: this.opts.lockDurationMs ?? DEFAULTS.lockDurationMs,
      stalledInterval: this.opts.stalledIntervalMs ?? DEFAULTS.stalledIntervalMs,
      maxStalledCount: this.opts.maxStalledCount ?? DEFAULTS.maxStalledCount,
      ...this.jobOptions(),
      settings: {
        backoffStrategy: (attemptsMade: number): number =>
          backoffDelayMs(attemptsMade, config.backoffBaseMs, config.backoffJitter, this.opts.random),
      },
    });
    this.worker.on('failed', (job, err) => void this.onFailed(job, err));
    this.worker.on('stalled', jobId => this.log.warn({ analysisId: jobId }, 'job stalled (worker lost its lock); BullMQ will retry it'));
    this.worker.on('error', err => this.log.error({ err }, 'bullmq worker error'));
  }

  /** Runs inside the BullMQ worker; delegates the whole lifecycle to runJob. */
  private async handle(job: Job<AnalysisJobData>, processor: JobProcessor): Promise<void> {
    const { analysisId, userId } = job.data;
    const { store, config } = this.opts;

    if (job.stalledCounter > 0) {
      // BullMQ re-delivered a job whose previous worker lost its lock. The database still says 'running'.
      const rec = await store.get(analysisId);
      if (rec?.status === 'running') {
        const hb = rec.heartbeatAt?.getTime() ?? 0;
        const age = (this.opts.now?.() ?? new Date()).getTime() - hb;
        if (age <= config.staleAfterMs) {
          throw new Error('Previous worker may still be running this job (fresh heartbeat); retrying later.');
        }
        await store.requeueStale(analysisId);
      }
    }

    const controller = new AbortController();
    this.controllers.set(analysisId, controller);
    try {
      const outcome = await runJob(
        { store, bus: this.opts.bus, config, workerId: this.workerId, log: this.log, now: this.opts.now },
        { analysisId, userId, processor, externalSignal: controller.signal },
      );
      if (outcome.kind === 'failed') {
        if (outcome.willRetry) throw new Error(`${outcome.code}: ${outcome.message}`);
        throw new UnrecoverableError(`${outcome.code}: ${outcome.message}`);
      }
    } finally {
      this.controllers.delete(analysisId);
    }
  }

  private async onFailed(job: Job<AnalysisJobData> | undefined, err: Error): Promise<void> {
    if (!job) return;
    const exhausted = err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!exhausted) return;
    try {
      const rec = await this.opts.store.get(job.data.analysisId);
      const record: DeadLetterRecord = {
        analysisId: job.data.analysisId,
        userId: job.data.userId,
        lastError: { code: rec?.errorCode ?? 'FAILED', message: rec?.errorMessage ?? err.message },
        attempts: rec?.attempts ?? job.attemptsMade,
        failedAt: (this.opts.now?.() ?? new Date()).toISOString(),
      };
      await this.getDeadQueue().add('dead', record);
      this.log.error({ analysisId: record.analysisId, attempts: record.attempts }, 'job moved to dead-letter queue');
    } catch (e) {
      this.log.error({ err: e, analysisId: job.data.analysisId }, 'could not write dead-letter record');
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const { closeDeadlineMs, abortGraceMs } = this.opts.config;
    const wait = (ms: number): { p: Promise<'timeout'>; cancel: () => void } => {
      let t: ReturnType<typeof setTimeout> | undefined;
      return {
        p: new Promise<'timeout'>(resolve => {
          t = setTimeout(() => resolve('timeout'), ms);
        }),
        cancel: () => clearTimeout(t),
      };
    };
    const worker = this.worker;
    if (worker) {
      // close() stops fetching new jobs and waits for active ones.
      const draining = worker.close();
      const d1 = wait(closeDeadlineMs);
      const first = await Promise.race([draining.then(() => 'drained' as const), d1.p]);
      d1.cancel();
      if (first === 'timeout') {
        this.log.warn({ inFlight: this.controllers.size }, 'close deadline reached: aborting in-flight jobs for release');
        for (const c of this.controllers.values()) c.abort(new JobAbortReason('shutdown'));
        const d2 = wait(abortGraceMs + 1_000);
        const second = await Promise.race([draining.then(() => 'drained' as const), d2.p]);
        d2.cancel();
        if (second === 'timeout') await worker.close(true);
      }
    }
    await this.queue?.close();
    await this.deadQueue?.close();
    if (this.subscriber) {
      try {
        await this.subscriber.unsubscribe(CANCEL_CHANNEL);
      } catch (err) {
        this.log.debug({ err }, 'cancel unsubscribe failed during close');
      }
    }
    const results = await Promise.allSettled(this.owned.map(c => c.quit()));
    for (const r of results) if (r.status === 'rejected') this.log.debug({ err: r.reason as unknown }, 'redis quit failed');
  }
}
