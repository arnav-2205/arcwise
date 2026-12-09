import { vi } from 'vitest';
import type { ProgressEvent } from '../../server/contracts/jobs';
import { LocalProgressBus } from '../../server/queue/progressBus';
import type { QueueConfig, QueueLogger } from '../../server/queue/types';
import { FakeJobStore } from '../support/fakeJobStore';

export const testConfig = (over: Partial<QueueConfig> = {}): QueueConfig => ({
  concurrency: 2,
  timeoutMs: 60_000,
  maxAttempts: 3,
  backoffBaseMs: 1_000,
  backoffJitter: 0,
  heartbeatMs: 1_000,
  staleAfterMs: 30_000,
  closeDeadlineMs: 5_000,
  abortGraceMs: 500,
  ...over,
});

export function recordingLogger(): QueueLogger & { lines: { level: string; msg?: string; obj: Record<string, unknown> }[] } {
  const lines: { level: string; msg?: string; obj: Record<string, unknown> }[] = [];
  const mk =
    (level: string) =>
    (obj: Record<string, unknown>, msg?: string): void => {
      lines.push({ level, msg, obj });
    };
  return { lines, debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') };
}

/** Bus that records everything published, on top of the real in-process bus. */
export class RecordingBus extends LocalProgressBus {
  readonly events: ProgressEvent[] = [];
  override async publish(e: ProgressEvent): Promise<void> {
    this.events.push(e);
    await super.publish(e);
  }
  statuses(id: string): string[] {
    return this.events.filter(e => e.analysisId === id).map(e => e.status);
  }
}

export function makeEnv(): { store: FakeJobStore; bus: RecordingBus } {
  return { store: new FakeJobStore(), bus: new RecordingBus() };
}

/** Flush microtasks (and any timers due now) under fake timers. */
export async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** A promise you resolve by hand. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
