import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyError, JobAbortReason, JobError } from '../../server/queue/errors';
import { runJob, type RunJobDeps } from '../../server/queue/runJob';
import type { JobProcessor } from '../../server/queue/types';
import { backoffDelayMs } from '../../server/queue/backoff';
import { deferred, makeEnv, settle, testConfig } from './helpers';

function setup(over: Parameters<typeof testConfig>[0] = {}) {
  const { store, bus } = makeEnv();
  store.seed('a1', 'u1');
  const deps: RunJobDeps = { store, bus, config: testConfig(over), workerId: 'w1' };
  return { store, bus, deps };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('runJob state machine', () => {
  it('happy path: queued -> running -> completed, publishing an event after every change', async () => {
    const { store, bus, deps } = setup();
    const processor: JobProcessor = async ctx => {
      expect(ctx.attempt).toBe(1);
      await ctx.report([{ key: 'clone', label: 'Cloning', status: 'running' }]);
      await ctx.report([{ key: 'clone', label: 'Cloning', status: 'done' }]);
    };
    const outcome = await runJob(deps, { analysisId: 'a1', userId: 'u1', processor });
    expect(outcome).toEqual({ kind: 'completed' });
    expect(store.records.get('a1')?.status).toBe('completed');
    expect(bus.statuses('a1')).toEqual(['running', 'running', 'running', 'completed']);
    const seqs = bus.events.map(e => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length); // strictly increasing: every write bumps seq
    expect(bus.events[2]?.stages[0]?.status).toBe('done');
  });

  it('skips (and never runs the processor) when the job is not queued', async () => {
    const { store, deps } = setup();
    await store.claim('a1', 'other-worker');
    const processor = vi.fn(async () => undefined);
    expect(await runJob(deps, { analysisId: 'a1', userId: 'u1', processor })).toEqual({ kind: 'skipped' });
    expect(processor).not.toHaveBeenCalled();
  });

  it('two workers racing for one job run the processor exactly once', async () => {
    const { deps } = setup();
    const gate = deferred();
    const processor = vi.fn(async () => gate.promise);
    const a = runJob({ ...deps, workerId: 'w1' }, { analysisId: 'a1', userId: 'u1', processor });
    const b = runJob({ ...deps, workerId: 'w2' }, { analysisId: 'a1', userId: 'u1', processor });
    await settle();
    gate.resolve();
    const kinds = [(await a).kind, (await b).kind].sort();
    expect(kinds).toEqual(['completed', 'skipped']);
    expect(processor).toHaveBeenCalledTimes(1);
  });

  it('heartbeats while running and stops after the job ends', async () => {
    const { store, deps } = setup({ heartbeatMs: 1_000 });
    const spy = vi.spyOn(store, 'heartbeat');
    const gate = deferred();
    const p = runJob(deps, { analysisId: 'a1', userId: 'u1', processor: () => gate.promise });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(spy).toHaveBeenCalledTimes(3);
    gate.resolve();
    await p;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('runJob failure handling', () => {
  it('a transient error with attempts left requeues the job (willRetry)', async () => {
    const { store, bus, deps } = setup({ maxAttempts: 3 });
    const out = await runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: async () => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      },
    });
    expect(out).toMatchObject({ kind: 'failed', code: 'ECONNRESET', willRetry: true, attempt: 1 });
    expect(store.records.get('a1')).toMatchObject({ status: 'queued', errorCode: 'ECONNRESET' });
    expect(bus.statuses('a1').at(-1)).toBe('queued');
  });

  it('the last attempt fails for good even for a retryable error', async () => {
    const { store, deps } = setup({ maxAttempts: 1 });
    const out = await runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: async () => {
        throw Object.assign(new Error('boom'), { code: 'ETIMEDOUT' });
      },
    });
    expect(out).toMatchObject({ kind: 'failed', willRetry: false });
    expect(store.records.get('a1')?.status).toBe('failed');
  });

  it('a validation/limit error is final on the first attempt', async () => {
    const { store, deps } = setup({ maxAttempts: 5 });
    const out = await runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: async () => {
        throw new JobError('The repository has more than 20,000 files.', 'LIMIT_EXCEEDED', false);
      },
    });
    expect(out).toMatchObject({ kind: 'failed', code: 'LIMIT_EXCEEDED', willRetry: false, attempt: 1 });
    expect(store.records.get('a1')).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('timeout aborts the signal and fails with TIMEOUT (retry per policy)', async () => {
    const { store, deps } = setup({ timeoutMs: 10_000, maxAttempts: 2 });
    let observed: AbortSignal | undefined;
    const processor: JobProcessor = ctx =>
      new Promise((_, reject) => {
        observed = ctx.signal;
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const p = runJob(deps, { analysisId: 'a1', userId: 'u1', processor });
    await vi.advanceTimersByTimeAsync(10_000);
    const out = await p;
    expect(observed?.aborted).toBe(true);
    expect(out).toMatchObject({ kind: 'failed', code: 'TIMEOUT', willRetry: true });
    expect(store.records.get('a1')?.status).toBe('queued');
  });

  it('timeout on the final attempt is a final failure', async () => {
    const { store, deps } = setup({ timeoutMs: 10_000, maxAttempts: 1 });
    const p = runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: ctx => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('x')))),
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toMatchObject({ kind: 'failed', code: 'TIMEOUT', willRetry: false });
    expect(store.records.get('a1')?.status).toBe('failed');
  });

  it('abandons a processor that ignores its abort signal after abortGraceMs', async () => {
    const { deps } = setup({ timeoutMs: 1_000, abortGraceMs: 500 });
    const never = new Promise<void>(() => undefined);
    const p = runJob(deps, { analysisId: 'a1', userId: 'u1', processor: () => never });
    await vi.advanceTimersByTimeAsync(1_499);
    let done = false;
    void p.then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect((await p).kind).toBe('failed');
  });

  it('reports "superseded" when the store refuses the final transition', async () => {
    const { store, deps } = setup();
    const out = await runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: async () => {
        await store.requeueStale('a1'); // someone else took the job away mid-run
      },
    });
    expect(out).toEqual({ kind: 'superseded' });
    expect(store.records.get('a1')?.status).toBe('queued');
  });
});

describe('runJob cancellation', () => {
  it('a DB cancel request is picked up by the poll and aborts the processor; final status cancelled', async () => {
    const { store, deps } = setup({ heartbeatMs: 1_000 });
    let signal: AbortSignal | undefined;
    const p = runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: ctx =>
        new Promise((_, rej) => {
          signal = ctx.signal;
          ctx.signal.addEventListener('abort', () => rej(new Error('stopped')));
        }),
    });
    await settle();
    await store.requestCancel('a1', 'u1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p).toEqual({ kind: 'cancelled' });
    expect(signal?.aborted).toBe(true);
    expect(store.records.get('a1')).toMatchObject({ status: 'cancelled', attempts: 1 });
  });

  it('an external cancel signal aborts immediately without waiting for a poll', async () => {
    const { store, deps } = setup({ heartbeatMs: 60_000 });
    const ext = new AbortController();
    const p = runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      externalSignal: ext.signal,
      processor: ctx => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('stopped')))),
    });
    await settle();
    ext.abort(new JobAbortReason('cancel'));
    expect(await p).toEqual({ kind: 'cancelled' });
    expect(store.records.get('a1')?.status).toBe('cancelled');
  });

  it('a shutdown abort releases the job back to queued even on the last attempt', async () => {
    const { store, deps } = setup({ maxAttempts: 1 });
    const ext = new AbortController();
    const p = runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      externalSignal: ext.signal,
      processor: ctx => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('stopped')))),
    });
    await settle();
    ext.abort(new JobAbortReason('shutdown'));
    expect(await p).toMatchObject({ kind: 'failed', code: 'SHUTDOWN', willRetry: true });
    expect(store.records.get('a1')?.status).toBe('queued');
  });

  it('an error thrown while a cancel is pending is recorded as cancelled, not failed', async () => {
    const { store, deps } = setup();
    const out = await runJob(deps, {
      analysisId: 'a1',
      userId: 'u1',
      processor: async () => {
        await store.requestCancel('a1', 'u1');
        throw new Error('something unrelated');
      },
    });
    expect(out).toEqual({ kind: 'cancelled' });
    expect(store.records.get('a1')?.status).toBe('cancelled');
  });
});

describe('error classification', () => {
  it.each([
    [Object.assign(new Error('x'), { code: 'ECONNRESET' }), true],
    [Object.assign(new Error('x'), { code: 'EAI_AGAIN' }), true],
    [Object.assign(new Error('x'), { status: 429 }), true],
    [Object.assign(new Error('x'), { status: 503 }), true],
    [Object.assign(new Error('x'), { status: 400 }), false],
    [Object.assign(new Error('x'), { status: 404 }), false],
    [Object.assign(new Error('x'), { name: 'ValidationError' }), false],
    [Object.assign(new Error('x'), { name: 'ZodError' }), false],
    [Object.assign(new Error('x'), { code: 'LIMIT_EXCEEDED' }), false],
    [new JobError('x', 'WHATEVER', false), false],
    [new JobError('x', 'WHATEVER', true), true],
    [new Error('mystery'), true],
    ['a string', true],
  ])('%#: retryable=%s', (err, retryable) => {
    expect(classifyError(err).retryable).toBe(retryable);
  });

  it('backoff formula is base * 2^(n-1) and jitter only ever shortens it', () => {
    expect([1, 2, 3, 4].map(n => backoffDelayMs(n, 2_000))).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(backoffDelayMs(3, 1_000, 0.5, () => 0)).toBe(2_000);
    expect(backoffDelayMs(3, 1_000, 0.5, () => 1)).toBe(4_000);
  });
});
