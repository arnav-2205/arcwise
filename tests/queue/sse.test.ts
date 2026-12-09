import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobRecord, ProgressEvent } from '../../server/contracts/jobs';
import { LocalProgressBus, toProgressEvent } from '../../server/queue/progressBus';
import { streamProgress, type StreamProgressOptions } from '../../server/queue/sse';
import { FakeJobStore } from '../support/fakeJobStore';
import { deferred, recordingLogger, settle } from './helpers';

class FakeRes extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  writeOk = true;
  writeHead(status: number, headers: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    return this;
  }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return this.writeOk;
  }
  end(): void {
    this.ended = true;
  }
  get text(): string {
    return this.chunks.join('');
  }
  /** Progress events written so far, parsed. */
  progress(): ProgressEvent[] {
    return this.chunks
      .filter(c => c.includes('event: progress'))
      .map(c => JSON.parse(c.split('data: ')[1]!.split('\n')[0]!) as ProgressEvent);
  }
}

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

function job(over: Partial<JobRecord> = {}): JobRecord {
  const store = new FakeJobStore();
  return { ...store.seed('a1', 'u1'), status: 'running', seq: 1, heartbeatAt: new Date(NOW), startedAt: new Date(NOW), ...over };
}
const ev = (seq: number, status: ProgressEvent['status'] = 'running'): ProgressEvent => toProgressEvent(job({ seq, status }));

function open(over: Partial<StreamProgressOptions> & { getJob?: () => Promise<JobRecord | null>; lastEventId?: string } = {}) {
  const bus = new LocalProgressBus();
  const res = new FakeRes();
  const req = Object.assign(new EventEmitter(), { headers: over.lastEventId ? { 'last-event-id': over.lastEventId } : {} });
  const log = recordingLogger();
  const done = streamProgress({
    req: req as unknown as IncomingMessage,
    res: res as unknown as ServerResponse,
    analysisId: 'a1',
    getJob: over.getJob ?? (async () => job()),
    bus,
    staleAfterMs: 30_000,
    log,
    now: () => Date.now(),
    ...over,
  });
  return { bus, res, req, done, log };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('SSE progress stream', () => {
  it('sends SSE headers, retry hint, then the DB snapshot FIRST (with id = seq)', async () => {
    const { res, bus } = open({ getJob: async () => job({ seq: 7 }) });
    await settle();
    expect(res.status).toBe(200);
    expect(res.headers['Content-Type']).toContain('text/event-stream');
    expect(res.headers['Cache-Control']).toContain('no-cache');
    expect(res.headers['X-Accel-Buffering']).toBe('no');
    expect(res.chunks[0]).toBe('retry: 3000\n\n');
    expect(res.chunks[1]).toMatch(/^id: 7\nevent: progress\ndata: /);
    expect(bus.listenerCount('a1')).toBe(1);
  });

  it('streams later bus events after the snapshot, with id = seq', async () => {
    const { res, bus } = open({ getJob: async () => job({ seq: 1 }) });
    await settle();
    await bus.publish(ev(2));
    await vi.advanceTimersByTimeAsync(150);
    expect(res.progress().map(e => e.seq)).toEqual([1, 2]);
    expect(res.text).toContain('id: 2\n');
  });

  it('honours Last-Event-ID: older/equal bus events are dropped, newer ones delivered', async () => {
    const { res, bus } = open({ lastEventId: '5', getJob: async () => job({ seq: 5 }) });
    await settle();
    await bus.publish(ev(4));
    await bus.publish(ev(5));
    await vi.advanceTimersByTimeAsync(150);
    expect(res.progress().map(e => e.seq)).toEqual([5]); // only the snapshot
    await bus.publish(ev(6));
    await vi.advanceTimersByTimeAsync(150);
    expect(res.progress().map(e => e.seq)).toEqual([5, 6]);
  });

  it('coalesces a burst into the latest event', async () => {
    const { res, bus } = open({ getJob: async () => job({ seq: 1 }), coalesceMs: 100 });
    await settle();
    for (const s of [2, 3, 4, 5]) await bus.publish(ev(s));
    await vi.advanceTimersByTimeAsync(100);
    expect(res.progress().map(e => e.seq)).toEqual([1, 5]);
  });

  it('does not lose an event published while the snapshot is still loading, and keeps order', async () => {
    const gate = deferred<JobRecord>();
    const { res, bus } = open({ getJob: () => gate.promise });
    await settle();
    await bus.publish(ev(3));
    await vi.advanceTimersByTimeAsync(500);
    expect(res.progress()).toEqual([]); // snapshot must be first on the wire
    gate.resolve(job({ seq: 2 }));
    await vi.advanceTimersByTimeAsync(150);
    expect(res.progress().map(e => e.seq)).toEqual([2, 3]);
  });

  it('writes a heartbeat comment every 15s', async () => {
    const { res } = open();
    await settle();
    expect(res.chunks.filter(c => c === ': heartbeat\n\n')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(res.chunks.filter(c => c === ': heartbeat\n\n')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(res.chunks.filter(c => c === ': heartbeat\n\n')).toHaveLength(3);
  });

  it('heartbeat tick re-reads the job and delivers an event a flaky pub/sub dropped', async () => {
    let current = job({ seq: 1 });
    const { res } = open({ getJob: async () => current });
    await settle();
    current = job({ seq: 4 }); // advanced without any bus event
    await vi.advanceTimersByTimeAsync(15_200);
    expect(res.progress().map(e => e.seq)).toEqual([1, 4]);
  });

  it('an already-terminal job: snapshot, done, end, everything cleaned up', async () => {
    const { res, bus, done } = open({ getJob: async () => job({ status: 'completed', seq: 9 }) });
    await done;
    expect(res.progress().map(e => e.status)).toEqual(['completed']);
    expect(res.text).toContain('event: done');
    expect(res.ended).toBe(true);
    expect(bus.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a terminal bus event ends the stream immediately (not delayed by coalescing)', async () => {
    const { res, bus, done } = open({ getJob: async () => job({ seq: 1 }), coalesceMs: 10_000 });
    await settle();
    await bus.publish(ev(2, 'failed'));
    await done;
    expect(res.progress().map(e => e.seq)).toEqual([1, 2]);
    expect(res.ended).toBe(true);
    expect(bus.listenerCount()).toBe(0);
  });

  it('client disconnect removes the subscription and every timer', async () => {
    const { res, bus, done } = open();
    await settle();
    expect(bus.listenerCount('a1')).toBe(1);
    res.emit('close');
    await done;
    expect(bus.listenerCount('a1')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const before = res.chunks.length;
    await bus.publish(ev(50));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(res.chunks.length).toBe(before);
  });

  it('a socket error cleans up too', async () => {
    const { res, bus, done } = open();
    await settle();
    res.emit('error', new Error('EPIPE'));
    await done;
    expect(bus.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a client that leaves while the bus subscription is still being set up does not leak it', async () => {
    const real = new LocalProgressBus();
    const gate = deferred();
    const slowBus = {
      publish: real.publish.bind(real),
      close: real.close.bind(real),
      subscribe: async (id: string, l: (e: ProgressEvent) => void) => {
        await gate.promise;
        return real.subscribe(id, l);
      },
    };
    const { res, done } = open({ bus: slowBus });
    await settle();
    res.emit('close');
    gate.resolve();
    await done;
    await settle();
    expect(real.listenerCount()).toBe(0);
  });

  it('sends event: stale once when a running job has no recent heartbeat, and re-arms after progress', async () => {
    const old = job({ seq: 1, heartbeatAt: new Date(NOW - 120_000) });
    const { res, bus } = open({ getJob: async () => old });
    await settle();
    expect(res.text.match(/event: stale/g)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15_100);
    expect(res.text.match(/event: stale/g)).toHaveLength(1); // not repeated
    await bus.publish(ev(2));
    await vi.advanceTimersByTimeAsync(150);
    expect(res.progress().map(e => e.seq)).toEqual([1, 2]);
  });

  it('does not flag a fresh running job, or a queued job, as stale', async () => {
    const a = open({ getJob: async () => job({ heartbeatAt: new Date(NOW - 1_000) }) });
    const b = open({ getJob: async () => job({ status: 'queued', heartbeatAt: null }) });
    await settle();
    expect(a.res.text).not.toContain('event: stale');
    expect(b.res.text).not.toContain('event: stale');
  });

  it('ends after the maximum connection age with a reconnect event', async () => {
    const { res, bus, done } = open({ maxAgeMs: 600_000 });
    await settle();
    await vi.advanceTimersByTimeAsync(600_000);
    await done;
    expect(res.text).toContain('event: reconnect');
    expect(res.ended).toBe(true);
    expect(bus.listenerCount()).toBe(0);
  });

  it('backpressure: while write() returns false only the latest event is kept and sent on drain', async () => {
    const { res, bus } = open({ getJob: async () => job({ seq: 1 }), coalesceMs: 10 });
    await settle();
    res.writeOk = false; // the next write fills the socket buffer
    await bus.publish(ev(2));
    await vi.advanceTimersByTimeAsync(20);
    expect(res.progress().map(e => e.seq)).toEqual([1, 2]);
    for (const s of [3, 4, 5, 6]) await bus.publish(ev(s));
    await vi.advanceTimersByTimeAsync(200);
    expect(res.progress().map(e => e.seq)).toEqual([1, 2]); // nothing written while blocked
    res.writeOk = true;
    res.emit('drain');
    expect(res.progress().map(e => e.seq)).toEqual([1, 2, 6]); // 3, 4, 5 skipped
  });

  it('reports a vanished job with event: gone and ends', async () => {
    const { res, done, bus } = open({ getJob: async () => null });
    await done;
    expect(res.text).toContain('event: gone');
    expect(res.ended).toBe(true);
    expect(bus.listenerCount()).toBe(0);
  });

  it('falls back to polling when the bus subscription fails', async () => {
    let current = job({ seq: 1 });
    const failingBus = {
      publish: async () => undefined,
      close: async () => undefined,
      subscribe: async () => {
        throw new Error('redis down');
      },
    };
    const { res, log } = open({ bus: failingBus, getJob: async () => current, fallbackPollMs: 2_000 });
    await settle();
    current = job({ seq: 2 });
    await vi.advanceTimersByTimeAsync(2_200);
    expect(res.progress().map(e => e.seq)).toEqual([1, 2]);
    expect(log.lines.some(l => l.level === 'warn' && /falling back/.test(l.msg ?? ''))).toBe(true);
  });
});

describe('SSE over a real HTTP connection', () => {
  it('delivers headers and a terminal snapshot over the wire, then closes the response', async () => {
    vi.useRealTimers();
    const bus = new LocalProgressBus();
    const server = http.createServer((req, res) => {
      void streamProgress({
        req,
        res,
        analysisId: 'a1',
        bus,
        staleAfterMs: 30_000,
        getJob: async () => job({ status: 'completed', seq: 3 }),
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const r = await fetch(`http://127.0.0.1:${port}/`);
      expect(r.headers.get('content-type')).toContain('text/event-stream');
      expect(r.headers.get('x-accel-buffering')).toBe('no');
      const body = await r.text(); // resolves only because the server ended the stream
      expect(body).toContain('retry: 3000');
      expect(body).toContain('id: 3\nevent: progress');
      expect(body).toContain('event: done');
      expect(bus.listenerCount()).toBe(0);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });
});
