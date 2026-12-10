/**
 * Progress fan-out. LocalProgressBus is for a single process; RedisProgressBus carries events from worker
 * processes to web processes over pub/sub (channel `arcwise:progress:<analysisId>`).
 * Pub/sub is best-effort and unordered across reconnects: consumers must treat `seq` as the ordering key and
 * always start from a database snapshot (see sse.ts).
 */
import { z } from 'zod';
import type { JobRecord, ProgressBus, ProgressEvent } from '../contracts/jobs';
import { noopLogger, type QueueLogger } from './types';

export const PROGRESS_CHANNEL_PREFIX = 'arcwise:progress:';
export const progressChannel = (analysisId: string): string => `${PROGRESS_CHANNEL_PREFIX}${analysisId}`;

export function toProgressEvent(rec: JobRecord, now: () => Date = () => new Date()): ProgressEvent {
  return {
    analysisId: rec.id,
    seq: rec.seq,
    status: rec.status,
    stages: rec.stages,
    errorCode: rec.errorCode,
    errorMessage: rec.errorMessage,
    at: now().toISOString(),
  };
}

const stageSchema = z.object({
  key: z.enum(['clone', 'parse', 'map', 'explain', 'risk', 'cost', 'assemble']),
  label: z.string(),
  status: z.enum(['pending', 'running', 'done', 'failed', 'skipped']),
  count: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});

export const progressEventSchema = z.object({
  analysisId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  stages: z.array(stageSchema),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  replay: z.object({ recommendationId: z.string(), done: z.number(), total: z.number() }).nullable().optional(),
  at: z.string(),
});

type Listener = (event: ProgressEvent) => void;

function deliver(listeners: Iterable<Listener>, event: ProgressEvent, log: QueueLogger): void {
  // Copy: a listener may unsubscribe while we iterate.
  for (const l of [...listeners]) {
    try {
      l(event);
    } catch (err) {
      log.error({ err, analysisId: event.analysisId }, 'progress listener threw');
    }
  }
}

export class LocalProgressBus implements ProgressBus {
  private readonly listeners = new Map<string, Set<Listener>>();
  constructor(private readonly log: QueueLogger = noopLogger) {}

  async publish(event: ProgressEvent): Promise<void> {
    const set = this.listeners.get(event.analysisId);
    if (set) deliver(set, event, this.log);
  }

  async subscribe(analysisId: string, listener: Listener): Promise<() => void> {
    let set = this.listeners.get(analysisId);
    if (!set) this.listeners.set(analysisId, (set = new Set()));
    // Wrap so subscribing the same function twice yields two independent subscriptions.
    const wrapped: Listener = e => listener(e);
    set.add(wrapped);
    return () => {
      const s = this.listeners.get(analysisId);
      if (!s) return;
      s.delete(wrapped);
      if (s.size === 0) this.listeners.delete(analysisId);
    };
  }

  /** Test/diagnostic helper. */
  listenerCount(analysisId?: string): number {
    if (analysisId !== undefined) return this.listeners.get(analysisId)?.size ?? 0;
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

/** The subset of an ioredis client the bus needs. */
export interface RedisPubSubClient {
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: 'message', cb: (channel: string, message: string) => void): unknown;
  quit(): Promise<unknown>;
}

export interface RedisProgressBusOptions {
  publisher: RedisPubSubClient;
  /** Must return a DEDICATED connection: a connection in subscriber mode cannot issue normal commands. */
  createSubscriber: () => RedisPubSubClient;
  log?: QueueLogger;
}

export class RedisProgressBus implements ProgressBus {
  private readonly publisher: RedisPubSubClient;
  private readonly createSubscriber: () => RedisPubSubClient;
  private readonly log: QueueLogger;
  private subscriber: RedisPubSubClient | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();
  /** Serialises SUBSCRIBE/UNSUBSCRIBE so a quick leave+join cannot interleave. */
  private ops: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(opts: RedisProgressBusOptions) {
    this.publisher = opts.publisher;
    this.createSubscriber = opts.createSubscriber;
    this.log = opts.log ?? noopLogger;
  }

  async publish(event: ProgressEvent): Promise<void> {
    if (this.closed) return;
    await this.publisher.publish(progressChannel(event.analysisId), JSON.stringify(event));
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.ops.then(fn, fn);
    this.ops = run.catch(() => undefined); // errors are surfaced to the caller of `run`, not to the chain
    return run;
  }

  private ensureSubscriber(): RedisPubSubClient {
    if (!this.subscriber) {
      const sub = this.createSubscriber();
      sub.on('message', (channel, message) => this.onMessage(channel, message));
      this.subscriber = sub;
    }
    return this.subscriber;
  }

  private onMessage(channel: string, message: string): void {
    if (!channel.startsWith(PROGRESS_CHANNEL_PREFIX)) return;
    const analysisId = channel.slice(PROGRESS_CHANNEL_PREFIX.length);
    let json: unknown;
    try {
      json = JSON.parse(message);
    } catch (err) {
      this.log.warn({ err, channel }, 'dropping progress message: invalid JSON');
      return;
    }
    const parsed = progressEventSchema.safeParse(json);
    if (!parsed.success) {
      this.log.warn({ channel, issues: parsed.error.issues.length }, 'dropping progress message: schema mismatch');
      return;
    }
    if (parsed.data.analysisId !== analysisId) {
      this.log.warn({ channel }, 'dropping progress message: analysisId does not match channel');
      return;
    }
    const set = this.listeners.get(analysisId);
    if (set) deliver(set, parsed.data, this.log);
  }

  async subscribe(analysisId: string, listener: Listener): Promise<() => Promise<void>> {
    if (this.closed) throw new Error('progress bus is closed');
    const channel = progressChannel(analysisId);
    const wrapped: Listener = e => listener(e);
    let set = this.listeners.get(analysisId);
    const first = !set;
    if (!set) this.listeners.set(analysisId, (set = new Set()));
    set.add(wrapped);
    if (first) {
      try {
        await this.enqueueOp(() => this.ensureSubscriber().subscribe(channel));
      } catch (err) {
        this.removeListener(analysisId, wrapped);
        throw err;
      }
    }
    let done = false;
    return async () => {
      if (done) return;
      done = true;
      const last = this.removeListener(analysisId, wrapped);
      if (last && !this.closed) {
        try {
          await this.enqueueOp(async () => {
            // A new subscriber may have joined while this op was queued: only unsubscribe if still empty.
            if (!this.listeners.has(analysisId)) await this.subscriber?.unsubscribe(channel);
          });
        } catch (err) {
          this.log.warn({ err, channel }, 'redis unsubscribe failed');
        }
      }
    };
  }

  /** Returns true when that was the last listener of the channel. */
  private removeListener(analysisId: string, l: Listener): boolean {
    const set = this.listeners.get(analysisId);
    if (!set) return false;
    set.delete(l);
    if (set.size === 0) {
      this.listeners.delete(analysisId);
      return true;
    }
    return false;
  }

  listenerCount(analysisId?: string): number {
    if (analysisId !== undefined) return this.listeners.get(analysisId)?.size ?? 0;
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    const results = await Promise.allSettled([this.subscriber?.quit(), this.publisher.quit()]);
    for (const r of results) if (r.status === 'rejected') this.log.warn({ err: r.reason as unknown }, 'redis quit failed');
  }
}
