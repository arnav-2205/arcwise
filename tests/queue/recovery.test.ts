import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryQueue } from '../../server/queue/inMemoryQueue';
import { recoverStaleJobs, startRecoveryLoop } from '../../server/queue/recovery';
import { deferred, makeEnv, recordingLogger, testConfig } from './helpers';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('stale job recovery', () => {
  it('a crashed worker (running + old heartbeat) is requeued and then completed by a healthy worker', async () => {
    const { store, bus } = makeEnv();
    // Simulate the crash: the job is 'running', claimed by a dead worker, heartbeat 60s ago.
    store.seed('j', 'u1', { status: 'running', attempts: 1, workerId: 'dead-worker', heartbeatAt: new Date(Date.now() - 60_000) });
    const queue = new InMemoryQueue({ store, bus, config: testConfig() });
    const runs: number[] = [];
    await queue.start(async ctx => {
      runs.push(ctx.attempt);
    });
    const res = await recoverStaleJobs({ store, queue, staleAfterMs: 30_000, bus });
    expect(res.requeued).toEqual(['j']);
    await vi.advanceTimersByTimeAsync(10);
    expect(runs).toEqual([2]); // attempt count carries over: the crash consumed attempt 1
    expect(store.records.get('j')?.status).toBe('completed');
    expect(bus.statuses('j')).toEqual(['queued', 'running', 'completed']);
    await queue.close();
  });

  it('leaves a running job with a fresh heartbeat alone', async () => {
    const { store, bus } = makeEnv();
    store.seed('j', 'u1', { status: 'running', workerId: 'w', heartbeatAt: new Date(Date.now() - 5_000) });
    const queue = new InMemoryQueue({ store, bus, config: testConfig() });
    const res = await recoverStaleJobs({ store, queue, staleAfterMs: 30_000 });
    expect(res.requeued).toEqual([]);
    expect(store.records.get('j')?.status).toBe('running');
  });

  it('skips a job that finished between findStale and requeue (race with a slow-but-alive worker)', async () => {
    const { store } = makeEnv();
    store.seed('j', 'u1', { status: 'running', workerId: 'w', heartbeatAt: new Date(0) });
    const enqueue = vi.fn(async () => ({ deduped: false }));
    const realFind = store.findStale.bind(store);
    store.findStale = async ms => {
      const found = await realFind(ms);
      await store.complete('j'); // the worker finishes right after we looked
      return found;
    };
    const res = await recoverStaleJobs({ store, queue: { enqueue }, staleAfterMs: 1 });
    expect(res.requeued).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(store.records.get('j')?.status).toBe('completed');
  });

  it('one failing job does not stop the sweep, and the failure is logged', async () => {
    const { store } = makeEnv();
    store.seed('bad', 'u1', { status: 'running', heartbeatAt: new Date(0) });
    store.seed('good', 'u1', { status: 'running', heartbeatAt: new Date(0) });
    const log = recordingLogger();
    const enqueue = vi.fn(async (job: { analysisId: string }) => {
      if (job.analysisId === 'bad') throw new Error('redis down');
      return { deduped: false };
    });
    const res = await recoverStaleJobs({ store, queue: { enqueue }, staleAfterMs: 1, log });
    expect(res).toEqual({ requeued: ['good'], failed: ['bad'] });
    expect(log.lines.some(l => l.level === 'error')).toBe(true);
  });

  it('the loop sweeps immediately and on every interval until stopped; sweeps never overlap', async () => {
    const { store } = makeEnv();
    const gate = deferred();
    let inFlight = 0;
    let maxInFlight = 0;
    let sweeps = 0;
    store.findStale = async () => {
      sweeps += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gate.promise;
      inFlight -= 1;
      return [];
    };
    const loop = startRecoveryLoop({ store, queue: { enqueue: async () => ({ deduped: false }) }, staleAfterMs: 1, intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(sweeps).toBe(1); // first sweep still blocked: later ticks were skipped
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sweeps).toBe(2);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sweeps).toBe(2);
    expect(maxInFlight).toBe(1);
  });
});
