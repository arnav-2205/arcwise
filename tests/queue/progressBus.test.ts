import { describe, expect, it, vi } from 'vitest';
import type { ProgressEvent } from '../../server/contracts/jobs';
import { LocalProgressBus, RedisProgressBus, progressChannel, type RedisPubSubClient } from '../../server/queue/progressBus';
import { recordingLogger } from './helpers';

const ev = (analysisId: string, seq: number, status: ProgressEvent['status'] = 'running'): ProgressEvent => ({
  analysisId,
  seq,
  status,
  stages: [{ key: 'clone', label: 'Cloning', status: 'running' }],
  errorCode: null,
  errorMessage: null,
  at: '2026-01-01T00:00:00.000Z',
});

describe('LocalProgressBus', () => {
  it('delivers in publish order and isolates analyses', async () => {
    const bus = new LocalProgressBus();
    const a: number[] = [];
    const b: number[] = [];
    await bus.subscribe('a', e => a.push(e.seq));
    await bus.subscribe('b', e => b.push(e.seq));
    for (const s of [1, 2, 3]) await bus.publish(ev('a', s));
    await bus.publish(ev('b', 9));
    expect(a).toEqual([1, 2, 3]);
    expect(b).toEqual([9]);
  });

  it('unsubscribe stops delivery and frees the channel; a throwing listener does not starve others', async () => {
    const log = recordingLogger();
    const bus = new LocalProgressBus(log);
    const got: number[] = [];
    await bus.subscribe('a', () => {
      throw new Error('bad listener');
    });
    const unsub = await bus.subscribe('a', e => got.push(e.seq));
    await bus.publish(ev('a', 1));
    await unsub();
    await bus.publish(ev('a', 2));
    expect(got).toEqual([1]);
    expect(bus.listenerCount('a')).toBe(1);
    expect(log.lines.filter(l => l.level === 'error')).toHaveLength(2);
  });
});

/** A tiny in-memory stand-in for Redis pub/sub with ioredis' "subscriber mode" restriction. */
class FakeBroker {
  readonly clients: FakeClient[] = [];
  create(): FakeClient {
    const c = new FakeClient(this);
    this.clients.push(c);
    return c;
  }
}
class FakeClient implements RedisPubSubClient {
  readonly subscribed = new Set<string>();
  readonly subscribeCalls: string[] = [];
  readonly unsubscribeCalls: string[] = [];
  readonly published: { channel: string; message: string }[] = [];
  private handlers: ((c: string, m: string) => void)[] = [];
  quit = vi.fn(async () => 'OK');
  constructor(private readonly broker: FakeBroker) {}
  async publish(channel: string, message: string): Promise<number> {
    if (this.subscribed.size > 0) throw new Error('connection is in subscriber mode');
    this.published.push({ channel, message });
    this.deliver(channel, message);
    return 1;
  }
  deliver(channel: string, message: string): void {
    for (const c of this.broker.clients) if (c.subscribed.has(channel)) c.handlers.forEach(h => h(channel, message));
  }
  async subscribe(channel: string): Promise<number> {
    this.subscribeCalls.push(channel);
    this.subscribed.add(channel);
    return this.subscribed.size;
  }
  async unsubscribe(channel: string): Promise<number> {
    this.unsubscribeCalls.push(channel);
    this.subscribed.delete(channel);
    return this.subscribed.size;
  }
  on(_event: 'message', cb: (channel: string, message: string) => void): this {
    this.handlers.push(cb);
    return this;
  }
}

function redisBus() {
  const broker = new FakeBroker();
  const publisher = broker.create();
  const log = recordingLogger();
  let subscriber: FakeClient | undefined;
  const bus = new RedisProgressBus({
    publisher,
    createSubscriber: () => (subscriber = broker.create()),
    log,
  });
  return { bus, publisher, broker, log, sub: (): FakeClient => subscriber as FakeClient };
}

describe('RedisProgressBus', () => {
  it('publishes to arcwise:progress:<id> from the publisher connection and delivers via a SEPARATE subscriber', async () => {
    const { bus, publisher, sub } = redisBus();
    const got: ProgressEvent[] = [];
    await bus.subscribe('abc', e => got.push(e));
    await bus.publish(ev('abc', 1));
    expect(publisher.published[0]?.channel).toBe('arcwise:progress:abc');
    expect(sub()).not.toBe(publisher);
    expect(got).toEqual([ev('abc', 1)]);
  });

  it('keeps per-analysis isolation and ordering', async () => {
    const { bus } = redisBus();
    const a: number[] = [];
    const b: number[] = [];
    await bus.subscribe('a', e => a.push(e.seq));
    await bus.subscribe('b', e => b.push(e.seq));
    await bus.publish(ev('a', 1));
    await bus.publish(ev('b', 5));
    await bus.publish(ev('a', 2));
    expect([a, b]).toEqual([[1, 2], [5]]);
  });

  it('drops malformed JSON, schema violations and mismatched ids, logging each', async () => {
    const { bus, sub, log } = redisBus();
    const got: ProgressEvent[] = [];
    await bus.subscribe('a', e => got.push(e));
    const ch = progressChannel('a');
    sub().deliver(ch, '{not json');
    sub().deliver(ch, JSON.stringify({ analysisId: 'a', seq: 'x' }));
    sub().deliver(ch, JSON.stringify({ ...ev('a', 1), status: 'exploded' }));
    sub().deliver(ch, JSON.stringify(ev('other', 1)));
    expect(got).toEqual([]);
    expect(log.lines.filter(l => l.level === 'warn')).toHaveLength(4);
    sub().deliver(ch, JSON.stringify(ev('a', 2)));
    expect(got.map(e => e.seq)).toEqual([2]);
  });

  it('subscribes once per channel and unsubscribes from Redis only when the LAST listener leaves', async () => {
    const { bus, sub } = redisBus();
    const u1 = await bus.subscribe('a', () => undefined);
    const u2 = await bus.subscribe('a', () => undefined);
    expect(sub().subscribeCalls).toEqual(['arcwise:progress:a']);
    await u1();
    expect(sub().unsubscribeCalls).toEqual([]);
    await u2();
    expect(sub().unsubscribeCalls).toEqual(['arcwise:progress:a']);
    expect(bus.listenerCount()).toBe(0);
    await u2(); // idempotent
    expect(sub().unsubscribeCalls).toHaveLength(1);
  });

  it('does not unsubscribe if a new listener joined while the unsubscribe was queued', async () => {
    const { bus, sub } = redisBus();
    const u1 = await bus.subscribe('a', () => undefined);
    const leaving = u1();
    const rejoin = bus.subscribe('a', () => undefined);
    await Promise.all([leaving, rejoin]);
    expect(sub().subscribed.has('arcwise:progress:a')).toBe(true);
  });

  it('close() quits both connections and stops publishing', async () => {
    const { bus, publisher, sub } = redisBus();
    await bus.subscribe('a', () => undefined);
    await bus.close();
    expect(publisher.quit).toHaveBeenCalled();
    expect(sub().quit).toHaveBeenCalled();
    await bus.publish(ev('a', 1));
    expect(publisher.published).toHaveLength(0);
  });
});
