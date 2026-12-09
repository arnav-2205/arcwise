/**
 * Behavioural contract every JobQueue backend must satisfy. Run against InMemoryQueue always and against
 * BullMqQueue only when TEST_REDIS_URL is set (see contract.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobQueue, DeadLetterRecord, QueueConfig } from '../../server/queue/types';
import type { FakeJobStore } from '../support/fakeJobStore';
import { type RecordingBus, makeEnv, testConfig } from './helpers';

export interface QueueHarness {
  queue: JobQueue;
  deadLetters(): Promise<DeadLetterRecord[]>;
  cleanup(): Promise<void>;
}
export interface QueueFactoryArgs {
  store: FakeJobStore;
  bus: RecordingBus;
  config: QueueConfig;
}
export interface ContractOptions {
  /** Backend runs on vitest fake timers (in-memory) or real time (live Redis). */
  fakeTimers: boolean;
  skip?: boolean;
  skipReason?: string;
}

export function describeQueueContract(name: string, factory: (a: QueueFactoryArgs) => Promise<QueueHarness>, o: ContractOptions): void {
  if (o.skip) console.warn(`[queue-contract] SKIPPED ${name}: ${o.skipReason ?? 'no reason given'}`);
  describe.skipIf(!!o.skip)(`JobQueue contract: ${name}`, () => {
    let store: FakeJobStore;
    let bus: RecordingBus;
    let h: QueueHarness;
    const config = testConfig({ backoffBaseMs: 50, heartbeatMs: 25, maxAttempts: 3, concurrency: 2, closeDeadlineMs: 2_000 });

    const waitFor = async (cond: () => boolean, what: string): Promise<void> => {
      for (let i = 0; i < 400; i++) {
        if (cond()) return;
        if (o.fakeTimers) await vi.advanceTimersByTimeAsync(10);
        else await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for: ${what}`);
    };
    /** Let any (wrongly) scheduled retry fire. */
    const idle = async (): Promise<void> => {
      if (o.fakeTimers) await vi.advanceTimersByTimeAsync(500);
      else await new Promise(r => setTimeout(r, 500));
    };
    const status = (id: string): string | undefined => store.records.get(id)?.status;

    beforeEach(async () => {
      if (o.fakeTimers) vi.useFakeTimers();
      ({ store, bus } = makeEnv());
      h = await factory({ store, bus, config });
    });
    afterEach(async () => {
      await h.cleanup();
      if (o.fakeTimers) vi.useRealTimers();
    });

    it('runs an enqueued job to completion', async () => {
      store.seed('c1');
      const seen: string[] = [];
      await h.queue.start(async ctx => {
        seen.push(ctx.analysisId);
      });
      expect(await h.queue.enqueue({ analysisId: 'c1', userId: 'u1' })).toEqual({ deduped: false });
      await waitFor(() => status('c1') === 'completed', 'c1 completed');
      expect(seen).toEqual(['c1']);
    });

    it('retries a transient failure and then completes', async () => {
      store.seed('c2');
      let calls = 0;
      await h.queue.start(async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      });
      await h.queue.enqueue({ analysisId: 'c2', userId: 'u1' });
      await waitFor(() => status('c2') === 'completed', 'c2 completed after retry');
      expect(calls).toBe(2);
      expect(store.records.get('c2')?.attempts).toBe(2);
    });

    it('does not retry a non-retryable error', async () => {
      store.seed('c3');
      let calls = 0;
      await h.queue.start(async () => {
        calls += 1;
        throw Object.assign(new Error('bad input'), { name: 'ValidationError' });
      });
      await h.queue.enqueue({ analysisId: 'c3', userId: 'u1' });
      await waitFor(() => status('c3') === 'failed', 'c3 failed');
      expect(calls).toBe(1);
      await idle();
    });

    it('exhausted attempts end failed and produce a dead-letter record', async () => {
      store.seed('c4');
      await h.queue.start(async () => {
        throw Object.assign(new Error('still down'), { code: 'ECONNRESET' });
      });
      await h.queue.enqueue({ analysisId: 'c4', userId: 'u1' });
      await waitFor(() => status('c4') === 'failed', 'c4 failed');
      let dl: DeadLetterRecord[] = [];
      await waitFor(() => {
        void h.deadLetters().then(d => (dl = d));
        return dl.length > 0;
      }, 'dead letter');
      expect(dl[0]).toMatchObject({ analysisId: 'c4', userId: 'u1', attempts: 3, lastError: { code: 'ECONNRESET' } });
    });

    it('dedupes a duplicate enqueue of the same analysis', async () => {
      store.seed('c5');
      const gate = { release: (): void => undefined };
      let runs = 0;
      await h.queue.start(
        () =>
          new Promise<void>(resolve => {
            runs += 1;
            gate.release = resolve;
          }),
      );
      expect(await h.queue.enqueue({ analysisId: 'c5', userId: 'u1' })).toEqual({ deduped: false });
      expect(await h.queue.enqueue({ analysisId: 'c5', userId: 'u1' })).toEqual({ deduped: true });
      await waitFor(() => runs === 1, 'job started');
      gate.release();
      await waitFor(() => status('c5') === 'completed', 'c5 completed');
      expect(runs).toBe(1);
    });

    it('cancelling a running job aborts it: final status cancelled, never retried', async () => {
      store.seed('c6');
      let aborted = false;
      let calls = 0;
      await h.queue.start(
        ctx =>
          new Promise<void>((_, reject) => {
            calls += 1;
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
      );
      await h.queue.enqueue({ analysisId: 'c6', userId: 'u1' });
      await waitFor(() => status('c6') === 'running', 'c6 running');
      await h.queue.cancel('c6');
      await waitFor(() => status('c6') === 'cancelled', 'c6 cancelled');
      expect(aborted).toBe(true);
      await idle();
      expect(calls).toBe(1);
    });

    it('cancelling a queued job means it never runs', async () => {
      store.seed('c7a');
      store.seed('c7b');
      store.seed('c7c');
      const ran: string[] = [];
      const holds: (() => void)[] = [];
      await h.queue.start(
        ctx =>
          new Promise<void>(resolve => {
            ran.push(ctx.analysisId);
            holds.push(resolve);
          }),
      );
      // concurrency is 2: the third job waits in the queue
      await h.queue.enqueue({ analysisId: 'c7a', userId: 'u1' });
      await h.queue.enqueue({ analysisId: 'c7b', userId: 'u1' });
      await h.queue.enqueue({ analysisId: 'c7c', userId: 'u1' });
      await waitFor(() => ran.length === 2, 'two running');
      await h.queue.cancel('c7c');
      expect(status('c7c')).toBe('cancelled');
      holds.forEach(r => r());
      await waitFor(() => status('c7a') === 'completed' && status('c7b') === 'completed', 'others complete');
      await idle();
      expect(ran).not.toContain('c7c');
      expect(bus.statuses('c7c')).toContain('cancelled');
    });
  });
}
