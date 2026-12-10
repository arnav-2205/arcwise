import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryQueue } from '../../server/queue/inMemoryQueue';
import type { JobProcessor, QueueConfig } from '../../server/queue/types';
import { deferred, makeEnv, settle, testConfig } from './helpers';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function make(over: Partial<QueueConfig> = {}, random?: () => number) {
  const { store, bus } = makeEnv();
  const queue = new InMemoryQueue({ store, bus, config: testConfig(over), random });
  return { store, bus, queue };
}

const transient = (): Error => Object.assign(new Error('reset'), { code: 'ECONNRESET' });

describe('InMemoryQueue retries', () => {
  it('retry delays are exactly base * 2^(attempt-1)', async () => {
    const { store, queue } = make({ backoffBaseMs: 1_000, maxAttempts: 4 });
    store.seed('j');
    const startedAt: number[] = [];
    await queue.start(async () => {
      startedAt.push(Date.now());
      throw transient();
    });
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(startedAt).toHaveLength(4);
    expect(startedAt.slice(1).map((t, i) => t - (startedAt[i] as number))).toEqual([1_000, 2_000, 4_000]);
    expect(store.records.get('j')).toMatchObject({ status: 'failed', attempts: 4 });
  });

  it('does not retry before the delay has elapsed', async () => {
    const { store, queue } = make({ backoffBaseMs: 1_000 });
    store.seed('j');
    let calls = 0;
    await queue.start(async () => {
      calls += 1;
      throw transient();
    });
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toBe(1);
    expect(queue.stats()).toMatchObject({ delayed: 1, active: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
  });

  it('jitter uses the injected random source and never exceeds the exact delay', async () => {
    const { store, queue } = make({ backoffBaseMs: 1_000, backoffJitter: 0.5, maxAttempts: 2 }, () => 0);
    store.seed('j');
    const t: number[] = [];
    await queue.start(async () => {
      t.push(Date.now());
      throw transient();
    });
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t[1]! - t[0]!).toBe(500);
  });

  it('exhausting attempts writes a dead-letter record with the last error', async () => {
    const { store, queue } = make({ maxAttempts: 2, backoffBaseMs: 100 });
    store.seed('j', 'user-9');
    await queue.start(async () => {
      throw transient();
    });
    await queue.enqueue({ analysisId: 'j', userId: 'user-9' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queue.deadLetters()).toHaveLength(1);
    expect(queue.deadLetters()[0]).toMatchObject({
      analysisId: 'j',
      userId: 'user-9',
      attempts: 2,
      lastError: { code: 'ECONNRESET', message: 'reset' },
    });
    expect(queue.stats()).toEqual({ ready: 0, delayed: 0, active: 0 });
  });

  it('a timeout aborts the processor and the job is retried per policy', async () => {
    const { store, queue } = make({ timeoutMs: 10_000, backoffBaseMs: 1_000, maxAttempts: 2 });
    store.seed('j');
    let calls = 0;
    const processor: JobProcessor = ctx => {
      calls += 1;
      if (calls > 1) return Promise.resolve();
      return new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    };
    await queue.start(processor);
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.records.get('j')).toMatchObject({ status: 'queued', errorCode: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.records.get('j')).toMatchObject({ status: 'completed', attempts: 2 });
  });

  it('cancelling a job that waits for its retry removes it', async () => {
    const { store, queue } = make({ backoffBaseMs: 1_000 });
    store.seed('j');
    let calls = 0;
    await queue.start(async () => {
      calls += 1;
      throw transient();
    });
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await settle();
    expect(queue.stats().delayed).toBe(1);
    await queue.cancel('j');
    expect(store.records.get('j')?.status).toBe('cancelled');
    expect(queue.stats().delayed).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);
  });
});

describe('InMemoryQueue scheduling', () => {
  it('never runs more than WORKER_CONCURRENCY jobs at once and drains everything', async () => {
    const { store, queue } = make({ concurrency: 2 });
    let current = 0;
    let max = 0;
    await queue.start(async () => {
      current += 1;
      max = Math.max(max, current);
      await new Promise(r => setTimeout(r, 100));
      current -= 1;
    });
    for (let i = 0; i < 7; i++) {
      store.seed(`j${i}`);
      await queue.enqueue({ analysisId: `j${i}`, userId: 'u1' });
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(max).toBe(2);
    expect([...store.records.values()].every(r => r.status === 'completed')).toBe(true);
  });

  it('runs lower priority numbers first, FIFO within a priority', async () => {
    const { store, queue } = make({ concurrency: 1 });
    const order: string[] = [];
    for (const [id, p] of [
      ['low', 10],
      ['high', 1],
      ['mid', 5],
      ['mid2', 5],
    ] as const) {
      store.seed(id);
      await queue.enqueue({ analysisId: id, userId: 'u1', priority: p });
    }
    await queue.start(async ctx => {
      order.push(ctx.analysisId);
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(order).toEqual(['high', 'mid', 'mid2', 'low']);
  });

  it('dedupes by analysis id and by idempotency key', async () => {
    const { store, queue } = make();
    store.seed('a');
    store.seed('b');
    expect(await queue.enqueue({ analysisId: 'a', userId: 'u1' }, { idempotencyKey: 'k1' })).toEqual({ deduped: false });
    expect(await queue.enqueue({ analysisId: 'a', userId: 'u1' })).toEqual({ deduped: true });
    expect(await queue.enqueue({ analysisId: 'b', userId: 'u1' }, { idempotencyKey: 'k1' })).toEqual({ deduped: true });
    expect(queue.stats().ready).toBe(1);
  });

  it('a finished analysis can be enqueued again (re-run)', async () => {
    const { store, queue } = make();
    store.seed('a');
    const runs: number[] = [];
    await queue.start(async ctx => {
      runs.push(ctx.attempt);
    });
    await queue.enqueue({ analysisId: 'a', userId: 'u1' });
    await settle();
    store.records.get('a')!.status = 'queued'; // a new run for the same analysis id
    expect(await queue.enqueue({ analysisId: 'a', userId: 'u1' })).toEqual({ deduped: false });
    await settle();
    expect(runs).toEqual([1, 2]);
  });
});

describe('InMemoryQueue graceful close', () => {
  it('waits for the in-flight job to finish', async () => {
    const { store, queue } = make({ closeDeadlineMs: 5_000 });
    store.seed('j');
    await queue.start(() => new Promise<void>(r => setTimeout(r, 3_000)));
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await settle();
    let closed = false;
    const closing = queue.close().then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(2_900);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await closing;
    expect(store.records.get('j')?.status).toBe('completed');
  });

  it('past the deadline it aborts the job and releases it to queued for another worker', async () => {
    const { store, queue } = make({ closeDeadlineMs: 1_000, maxAttempts: 1 });
    store.seed('j');
    await queue.start(ctx => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('stopped')))));
    await queue.enqueue({ analysisId: 'j', userId: 'u1' });
    await settle();
    const closing = queue.close();
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
    expect(store.records.get('j')?.status).toBe('queued'); // released even though maxAttempts is 1
  });

  it('stops scheduling queued work and rejects new enqueues', async () => {
    const { store, queue } = make({ concurrency: 1 });
    store.seed('a');
    store.seed('b');
    const gate = deferred();
    const ran: string[] = [];
    await queue.start(async ctx => {
      ran.push(ctx.analysisId);
      await gate.promise;
    });
    await queue.enqueue({ analysisId: 'a', userId: 'u1' });
    await queue.enqueue({ analysisId: 'b', userId: 'u1' });
    await settle();
    const closing = queue.close();
    gate.resolve();
    await closing;
    expect(ran).toEqual(['a']);
    expect(store.records.get('b')?.status).toBe('queued');
    await expect(queue.enqueue({ analysisId: 'c', userId: 'u1' })).rejects.toThrow(/closed/);
  });
});
