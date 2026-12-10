/**
 * In-process JobQueue: identical semantics to the BullMQ adapter without Redis. Used for single-process
 * development and as the reference implementation of the queue contract tests.
 *
 * Durability note: the *transport* (this process's memory) is lost on exit, but job state lives in the store.
 * Jobs left 'queued' in the store after a restart are not re-enqueued automatically; the lead's startup code
 * should re-enqueue them (see recovery.ts for crashed 'running' jobs).
 */
import { randomUUID } from 'node:crypto';
import type { JobStateStore, ProgressBus } from '../contracts/jobs';
import { backoffDelayMs } from './backoff';
import { recordCancel } from './cancel';
import { JobAbortReason } from './errors';
import { runJob, type RunJobOutcome } from './runJob';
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

export interface InMemoryQueueOptions {
  store: JobStateStore;
  bus: ProgressBus;
  config: QueueConfig;
  log?: QueueLogger;
  /** Injectable for deterministic jitter tests. */
  random?: () => number;
  workerId?: string;
  now?: () => Date;
}

type EntryState = 'ready' | 'delayed' | 'active';
interface Entry {
  id: string;
  userId: string;
  priority: number;
  order: number;
  state: EntryState;
  idempotencyKey?: string;
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  infraFailures: number;
}

const MAX_DEAD_LETTERS = 1000;

export class InMemoryQueue implements JobQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly keys = new Map<string, string>();
  private readonly running = new Set<Promise<void>>();
  private readonly dead: DeadLetterRecord[] = [];
  private processor: JobProcessor | null = null;
  private counter = 0;
  private closing = false;
  private readonly log: QueueLogger;
  private readonly workerId: string;

  constructor(private readonly opts: InMemoryQueueOptions) {
    this.log = opts.log ?? noopLogger;
    this.workerId = opts.workerId ?? `mem-${randomUUID().slice(0, 8)}`;
  }

  async enqueue(job: EnqueueJob, o: EnqueueOptions = {}): Promise<EnqueueResult> {
    if (this.closing) throw new Error('queue is closed');
    if (this.entries.has(job.analysisId)) return { deduped: true };
    if (o.idempotencyKey && this.keys.has(o.idempotencyKey)) return { deduped: true };
    const entry: Entry = {
      id: job.analysisId,
      userId: job.userId,
      priority: job.priority ?? DEFAULT_PRIORITY,
      order: this.counter++,
      state: 'ready',
      idempotencyKey: o.idempotencyKey,
      infraFailures: 0,
    };
    this.entries.set(entry.id, entry);
    if (o.idempotencyKey) this.keys.set(o.idempotencyKey, entry.id);
    this.pump();
    return { deduped: false };
  }

  async start(processor: JobProcessor): Promise<void> {
    if (this.processor) throw new Error('queue already started');
    this.processor = processor;
    this.pump();
  }

  async cancel(analysisId: string): Promise<void> {
    const rec = await recordCancel(this.opts.store, this.opts.bus, analysisId, this.log);
    const entry = this.entries.get(analysisId);
    if (!entry) return;
    if (entry.state === 'active') {
      entry.controller?.abort(new JobAbortReason('cancel'));
    } else if (rec?.status === 'cancelled') {
      this.remove(entry);
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    // Waiting/delayed jobs stay 'queued' in the store; they are simply no longer scheduled by this process.
    for (const e of [...this.entries.values()]) if (e.state !== 'active') this.remove(e);
    if (this.running.size === 0) return;
    const all = Promise.allSettled([...this.running]);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'deadline'>(resolve => {
      deadline = setTimeout(() => resolve('deadline'), this.opts.config.closeDeadlineMs);
    });
    const res = await Promise.race([all.then(() => 'drained' as const), expired]);
    clearTimeout(deadline);
    if (res === 'deadline') {
      this.log.warn({ inFlight: this.running.size }, 'close deadline reached: aborting in-flight jobs');
      for (const e of this.entries.values()) e.controller?.abort(new JobAbortReason('shutdown'));
      await all;
    }
  }

  /** Jobs that exhausted their attempts (most recent last). */
  deadLetters(): readonly DeadLetterRecord[] {
    return this.dead;
  }

  stats(): { ready: number; delayed: number; active: number } {
    const s = { ready: 0, delayed: 0, active: 0 };
    for (const e of this.entries.values()) s[e.state === 'ready' ? 'ready' : e.state === 'delayed' ? 'delayed' : 'active'] += 1;
    return s;
  }

  private remove(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    this.entries.delete(e.id);
    if (e.idempotencyKey) this.keys.delete(e.idempotencyKey);
  }

  private nextReady(): Entry | null {
    let best: Entry | null = null;
    for (const e of this.entries.values()) {
      if (e.state !== 'ready') continue;
      if (!best || e.priority < best.priority || (e.priority === best.priority && e.order < best.order)) best = e;
    }
    return best;
  }

  private pump(): void {
    if (!this.processor || this.closing) return;
    while (this.running.size < this.opts.config.concurrency) {
      const e = this.nextReady();
      if (!e) return;
      this.launch(e, this.processor);
    }
  }

  private launch(e: Entry, processor: JobProcessor): void {
    e.state = 'active';
    e.controller = new AbortController();
    const p: Promise<void> = Promise.resolve().then(async (): Promise<void> => {
      try {
        const outcome = await runJob(
          {
            store: this.opts.store,
            bus: this.opts.bus,
            config: this.opts.config,
            workerId: this.workerId,
            log: this.log,
            now: this.opts.now,
          },
          { analysisId: e.id, userId: e.userId, processor, externalSignal: e.controller?.signal },
        );
        this.afterRun(e, outcome);
      } catch (err) {
        this.afterInfraError(e, err);
      } finally {
        e.controller = undefined;
        this.running.delete(p);
        this.pump();
      }
    });
    this.running.add(p);
  }

  private afterRun(e: Entry, outcome: RunJobOutcome): void {
    if (outcome.kind === 'failed') {
      if (outcome.willRetry && !this.closing) {
        this.scheduleRetry(
          e,
          backoffDelayMs(outcome.attempt, this.opts.config.backoffBaseMs, this.opts.config.backoffJitter, this.opts.random),
        );
        return;
      }
      if (!outcome.willRetry) {
        this.dead.push({
          analysisId: e.id,
          userId: e.userId,
          lastError: { code: outcome.code, message: outcome.message },
          attempts: outcome.attempt,
          failedAt: (this.opts.now ?? ((): Date => new Date()))().toISOString(),
        });
        if (this.dead.length > MAX_DEAD_LETTERS) this.dead.shift();
      }
    }
    this.remove(e);
  }

  private afterInfraError(e: Entry, err: unknown): void {
    e.infraFailures += 1;
    if (!this.closing && e.infraFailures < this.opts.config.maxAttempts) {
      this.log.warn({ err, analysisId: e.id, failures: e.infraFailures }, 'job infrastructure error; retrying');
      this.scheduleRetry(
        e,
        backoffDelayMs(e.infraFailures, this.opts.config.backoffBaseMs, this.opts.config.backoffJitter, this.opts.random),
      );
      return;
    }
    this.log.error({ err, analysisId: e.id }, 'job dropped after infrastructure errors; recovery will requeue it if it is stuck running');
    this.remove(e);
  }

  private scheduleRetry(e: Entry, delayMs: number): void {
    e.state = 'delayed';
    e.timer = setTimeout(() => {
      e.timer = undefined;
      e.state = 'ready';
      this.pump();
    }, delayMs);
  }
}
