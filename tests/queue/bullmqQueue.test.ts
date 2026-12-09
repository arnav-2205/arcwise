/**
 * BullMqQueue adapter configuration tests WITHOUT Redis: the `bullmq` module is mocked and we assert the
 * options actually handed to it. This does NOT prove behaviour against a live Redis (see contract.test.ts).
 */
import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockJob {
  id: string;
  data: { analysisId: string; userId: string };
  opts: { attempts?: number };
  attemptsMade: number;
  stalledCounter: number;
  getState: () => Promise<string>;
  remove: ReturnType<typeof vi.fn>;
}

const h = vi.hoisted(() => ({
  queues: [] as {
    name: string;
    opts: Record<string, unknown>;
    add: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }[],
  workers: [] as {
    name: string;
    processor: (job: unknown) => Promise<void>;
    opts: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    handlers: Record<string, (...a: any[]) => void>; // eslint-disable-line @typescript-eslint/no-explicit-any
    close: ReturnType<typeof vi.fn>;
  }[],
  existing: null as unknown,
}));

vi.mock('bullmq', () => {
  class Queue {
    add = vi.fn(async () => undefined);
    getJob = vi.fn(async () => h.existing);
    close = vi.fn(async () => undefined);
    constructor(
      public name: string,
      public opts: Record<string, unknown>,
    ) {
      h.queues.push(this);
    }
  }
  class Worker {
    handlers: Record<string, (...a: unknown[]) => void> = {};
    close = vi.fn(async () => undefined);
    constructor(
      public name: string,
      public processor: (job: unknown) => Promise<void>,
      public opts: Record<string, unknown>,
    ) {
      h.workers.push(this as never);
    }
    on(ev: string, fn: (...a: unknown[]) => void): this {
      this.handlers[ev] = fn;
      return this;
    }
  }
  class UnrecoverableError extends Error {}
  return { Queue, Worker, UnrecoverableError };
});

import { BullMqQueue, ANALYSIS_QUEUE, CANCEL_CHANNEL, DEAD_LETTER_QUEUE } from '../../server/queue/bullmqQueue';
import { checkRedis, redisOptionsFor } from '../../server/queue/redis';
import { FakeJobStore } from '../support/fakeJobStore';
import { RecordingBus, testConfig } from './helpers';

class FakeRedis {
  set = vi.fn(async (..._a: unknown[]) => 'OK' as string | null);
  publish = vi.fn(async (..._a: unknown[]) => 1);
  subscribe = vi.fn(async (..._a: unknown[]) => 1);
  unsubscribe = vi.fn(async (..._a: unknown[]) => 1);
  quit = vi.fn(async () => 'OK');
  handlers: ((c: string, m: string) => void)[] = [];
  on(_e: string, cb: (c: string, m: string) => void): this {
    this.handlers.push(cb);
    return this;
  }
}

function make(over: Partial<ReturnType<typeof testConfig>> = {}) {
  const store = new FakeJobStore();
  const bus = new RecordingBus();
  const conns: Record<string, FakeRedis[]> = {};
  const queue = new BullMqQueue({
    store,
    bus,
    config: testConfig({ concurrency: 3, maxAttempts: 4, backoffBaseMs: 2_000, ...over }),
    createConnection: role => {
      const c = new FakeRedis();
      (conns[role] ??= []).push(c);
      return c as unknown as Redis;
    },
  });
  return { store, bus, queue, conns };
}

beforeEach(() => {
  h.queues.length = 0;
  h.workers.length = 0;
  h.existing = null;
});

describe('BullMqQueue options', () => {
  it('enqueue passes jobId=analysisId, attempts, custom backoff, priority and removeOn* to BullMQ', async () => {
    const { queue } = make();
    expect(await queue.enqueue({ analysisId: 'an1', userId: 'u1', priority: 3 })).toEqual({ deduped: false });
    const q = h.queues.find(x => x.name === ANALYSIS_QUEUE)!;
    expect(q.add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = q.add.mock.calls[0] as [string, unknown, Record<string, unknown>];
    expect(name).toBe('analyze');
    expect(data).toEqual({ analysisId: 'an1', userId: 'u1' });
    expect(opts).toMatchObject({
      jobId: 'an1',
      attempts: 4,
      backoff: { type: 'custom' },
      priority: 3,
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
    });
  });

  it('applies a default priority when none is given', async () => {
    const { queue } = make();
    await queue.enqueue({ analysisId: 'an1', userId: 'u1' });
    expect((h.queues[0]!.add.mock.calls[0] as unknown[])[2]).toMatchObject({ priority: 10 });
  });

  it('reports deduped when a live job with the same id exists, without adding', async () => {
    const { queue } = make();
    h.existing = { getState: async () => 'active', remove: vi.fn() };
    expect(await queue.enqueue({ analysisId: 'an1', userId: 'u1' })).toEqual({ deduped: true });
    expect(h.queues[0]!.add).not.toHaveBeenCalled();
  });

  it('removes a retained finished job so a legitimate re-run is not silently ignored', async () => {
    const { queue } = make();
    const remove = vi.fn(async () => undefined);
    h.existing = { getState: async () => 'completed', remove };
    expect(await queue.enqueue({ analysisId: 'an1', userId: 'u1' })).toEqual({ deduped: false });
    expect(remove).toHaveBeenCalled();
    expect(h.queues[0]!.add).toHaveBeenCalled();
  });

  it('an already-used idempotency key is deduped via SET NX and never reaches BullMQ', async () => {
    const { queue, conns } = make();
    conns.producer![0]!.set.mockResolvedValueOnce(null);
    expect(await queue.enqueue({ analysisId: 'an1', userId: 'u1' }, { idempotencyKey: 'k' })).toEqual({ deduped: true });
    expect(conns.producer![0]!.set).toHaveBeenCalledWith('arcwise:idem:k', 'an1', 'EX', 86_400, 'NX');
    expect(h.queues[0]!.add).not.toHaveBeenCalled();
  });

  it('start builds a Worker with concurrency, lock/stall settings and a backoff matching the in-memory formula', async () => {
    const { queue, conns } = make();
    await queue.start(async () => undefined);
    const w = h.workers[0]!;
    expect(w.name).toBe(ANALYSIS_QUEUE);
    expect(w.opts).toMatchObject({ concurrency: 3, lockDuration: 60_000, stalledInterval: 30_000, maxStalledCount: 2 });
    const strat = w.opts.settings.backoffStrategy as (n: number) => number;
    expect([1, 2, 3].map(strat)).toEqual([2_000, 4_000, 8_000]);
    expect(conns.worker).toHaveLength(1);
    expect(conns.subscriber).toHaveLength(1);
    expect(conns.subscriber![0]).not.toBe(conns.producer![0]); // dedicated subscriber connection
    expect(conns.subscriber![0]!.subscribe).toHaveBeenCalledWith(CANCEL_CHANNEL);
  });
});

describe('BullMqQueue cancel', () => {
  it('records the cancel in the database and publishes to arcwise:cancel; queued Redis job is removed', async () => {
    const { queue, store, conns } = make();
    store.seed('an1', 'u1');
    const remove = vi.fn(async () => undefined);
    h.existing = { getState: async () => 'waiting', remove };
    await queue.cancel('an1');
    expect(store.records.get('an1')?.status).toBe('cancelled');
    expect(remove).toHaveBeenCalled();
    expect(conns.publisher![0]!.publish).toHaveBeenCalledWith('arcwise:cancel', JSON.stringify({ analysisId: 'an1' }));
  });

  it('a running job is not removed (locked); the worker is told to abort through pub/sub', async () => {
    const { queue, store, conns } = make();
    store.seed('an1', 'u1', { status: 'running', workerId: 'w', heartbeatAt: new Date() });
    h.existing = { getState: async () => 'active', remove: vi.fn() };
    await queue.cancel('an1');
    expect(store.records.get('an1')).toMatchObject({ status: 'running', cancelRequested: true });
    expect((h.existing as MockJob).remove).not.toHaveBeenCalled();
    expect(conns.publisher![0]!.publish).toHaveBeenCalledWith('arcwise:cancel', expect.any(String));
  });

  it('a cancel message from another process aborts the running processor immediately; malformed messages are ignored', async () => {
    const { queue, store, conns } = make();
    store.seed('an1', 'u1');
    let signal: AbortSignal | undefined;
    await queue.start(
      ctx =>
        new Promise<void>((_, rej) => {
          signal = ctx.signal;
          ctx.signal.addEventListener('abort', () => rej(new Error('stopped')));
        }),
    );
    const job = { data: { analysisId: 'an1', userId: 'u1' }, opts: { attempts: 4 }, attemptsMade: 0, stalledCounter: 0 };
    const running = h.workers[0]!.processor(job);
    await vi.waitFor(() => expect(signal).toBeDefined());
    const sub = conns.subscriber![0]!;
    sub.handlers.forEach(fn => fn(CANCEL_CHANNEL, 'garbage'));
    expect(signal!.aborted).toBe(false);
    sub.handlers.forEach(fn => fn(CANCEL_CHANNEL, JSON.stringify({ analysisId: 'an1' })));
    await running; // cancelled outcome: processor wrapper resolves without throwing (BullMQ marks it completed)
    expect(store.records.get('an1')?.status).toBe('cancelled');
  });
});

describe('BullMqQueue job handling', () => {
  const jobOf = (over: Partial<MockJob> = {}): MockJob =>
    ({
      id: 'an1',
      data: { analysisId: 'an1', userId: 'u1' },
      opts: { attempts: 4 },
      attemptsMade: 0,
      stalledCounter: 0,
      getState: async () => 'active',
      remove: vi.fn(),
      ...over,
    }) as MockJob;

  it('maps a retryable failure to a thrown Error and a final failure to UnrecoverableError (so BullMQ does not retry it)', async () => {
    const { queue, store } = make({ maxAttempts: 2 });
    store.seed('an1', 'u1');
    await queue.start(async () => {
      throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    });
    const { UnrecoverableError } = await import('bullmq');
    const p = h.workers[0]!.processor;
    const first = await p(jobOf()).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(Error);
    expect(first).not.toBeInstanceOf(UnrecoverableError);
    expect(store.records.get('an1')?.status).toBe('queued');
    const second = await p(jobOf({ attemptsMade: 1 })).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(UnrecoverableError);
    expect(store.records.get('an1')?.status).toBe('failed');
  });

  it('a stalled redelivery of a job whose worker died is requeued in the DB and then run through runJob', async () => {
    const { queue, store } = make();
    store.seed('an1', 'u1', { status: 'running', attempts: 1, workerId: 'dead', heartbeatAt: new Date(Date.now() - 3_600_000) });
    const ran = vi.fn(async () => undefined);
    await queue.start(ran);
    await h.workers[0]!.processor(jobOf({ stalledCounter: 1 }));
    expect(ran).toHaveBeenCalledTimes(1);
    expect(store.records.get('an1')).toMatchObject({ status: 'completed', attempts: 2 });
  });

  it('a stalled redelivery whose previous worker still has a fresh heartbeat is NOT run (no double execution)', async () => {
    const { queue, store } = make();
    store.seed('an1', 'u1', { status: 'running', attempts: 1, workerId: 'alive', heartbeatAt: new Date() });
    const ran = vi.fn(async () => undefined);
    await queue.start(ran);
    await expect(h.workers[0]!.processor(jobOf({ stalledCounter: 1 }))).rejects.toThrow(/fresh heartbeat/);
    expect(ran).not.toHaveBeenCalled();
  });

  it('writes a dead-letter record {analysisId,userId,lastError,attempts,failedAt} when attempts are exhausted', async () => {
    const { queue, store } = make();
    store.seed('an1', 'u1', { status: 'failed', attempts: 4, errorCode: 'ECONNRESET', errorMessage: 'reset' });
    await queue.start(async () => undefined);
    await h.workers[0]!.handlers.failed!(jobOf({ attemptsMade: 4 }), new Error('x'));
    await vi.waitFor(() => expect(h.queues.find(q => q.name === DEAD_LETTER_QUEUE)?.add).toHaveBeenCalled());
    const dlq = h.queues.find(q => q.name === DEAD_LETTER_QUEUE)!;
    const rec = (dlq.add.mock.calls[0] as unknown[])[1];
    expect(rec).toMatchObject({ analysisId: 'an1', userId: 'u1', attempts: 4, lastError: { code: 'ECONNRESET', message: 'reset' } });
    expect(typeof (rec as { failedAt: string }).failedAt).toBe('string');
  });

  it('does not dead-letter a failure that BullMQ will still retry', async () => {
    const { queue } = make();
    await queue.start(async () => undefined);
    await h.workers[0]!.handlers.failed!(jobOf({ attemptsMade: 1 }), new Error('x'));
    expect(h.queues.find(q => q.name === DEAD_LETTER_QUEUE)).toBeUndefined();
  });

  it('close() closes the worker, both queues and quits every connection it created', async () => {
    const { queue, conns } = make();
    await queue.start(async () => undefined);
    await queue.enqueue({ analysisId: 'x', userId: 'u' });
    await queue.close();
    expect(h.workers[0]!.close).toHaveBeenCalled();
    expect(h.queues.every(q => q.close.mock.calls.length === 1)).toBe(true);
    for (const list of Object.values(conns)) for (const c of list) expect(c.quit).toHaveBeenCalled();
    await expect(queue.enqueue({ analysisId: 'y', userId: 'u' })).rejects.toThrow(/closed/);
  });
});

describe('redis helpers', () => {
  it('worker and subscriber connections use maxRetriesPerRequest: null; request/response roles fail fast', () => {
    expect(redisOptionsFor('worker').maxRetriesPerRequest).toBeNull();
    expect(redisOptionsFor('subscriber').maxRetriesPerRequest).toBeNull();
    expect(redisOptionsFor('producer').maxRetriesPerRequest).toBe(3);
  });

  it('checkRedis passes for noeviction, warns for an evicting policy', async () => {
    const mk = (policy: string) => ({ ping: async () => 'PONG', config: async () => ['maxmemory-policy', policy] });
    expect(await checkRedis(mk('noeviction'))).toEqual({ reachable: true, maxmemoryPolicy: 'noeviction', warning: null });
    const bad = await checkRedis(mk('allkeys-lru'));
    expect(bad.warning?.code).toBe('EVICTION_POLICY');
    expect(bad.maxmemoryPolicy).toBe('allkeys-lru');
  });

  it('checkRedis does not throw when CONFIG is forbidden (managed Redis) and when Redis is down', async () => {
    const forbidden = await checkRedis({
      ping: async () => 'PONG',
      config: async () => {
        throw new Error('ERR unknown command `CONFIG`');
      },
    });
    expect(forbidden).toMatchObject({ reachable: true, maxmemoryPolicy: null, warning: { code: 'POLICY_UNKNOWN' } });
    const down = await checkRedis({
      ping: async () => {
        throw new Error('ECONNREFUSED');
      },
      config: async () => [],
    });
    expect(down).toMatchObject({ reachable: false, warning: { code: 'UNREACHABLE' } });
  });
});
