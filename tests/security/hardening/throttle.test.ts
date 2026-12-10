import { describe, expect, it } from 'vitest';
import { MemoryAttemptLimiter } from '../../../server/authn/throttle';

function make(maxKeys = 10_000) {
  let t = 1_000_000;
  const limiter = new MemoryAttemptLimiter({ now: () => t, maxKeys });
  return { limiter, advance: (ms: number) => (t += ms) };
}
const fail = async (l: MemoryAttemptLimiter, key: string, n: number) => {
  for (let i = 0; i < n; i++) await l.recordFailure([key]);
};

describe('MemoryAttemptLimiter', () => {
  it('allows attempts below the threshold and locks out at the threshold', async () => {
    const { limiter } = make();
    await fail(limiter, 'login:acct:x', 4);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(0);
    await fail(limiter, 'login:acct:x', 1);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(60);
  });

  it('counts down and unlocks when time passes', async () => {
    const { limiter, advance } = make();
    await fail(limiter, 'login:acct:x', 5);
    advance(30_000);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(30);
    advance(30_001);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(0);
  });

  it('escalates the lockout (60 s, 120 s, 240 s ...) and caps it at 15 minutes', async () => {
    const { limiter, advance } = make();
    const waits: number[] = [];
    for (let round = 0; round < 7; round++) {
      await fail(limiter, 'login:acct:x', 5);
      const w = await limiter.retryAfterSec(['login:acct:x']);
      waits.push(w);
      advance(w * 1000 + 1);
    }
    expect(waits).toEqual([60, 120, 240, 480, 900, 900, 900]);
  });

  it('forgets old failures outside the sliding window', async () => {
    const { limiter, advance } = make();
    await fail(limiter, 'login:acct:x', 4);
    advance(16 * 60_000);
    await fail(limiter, 'login:acct:x', 4);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(0);
  });

  it('reset clears the history and the escalation', async () => {
    const { limiter } = make();
    await fail(limiter, 'login:acct:x', 5);
    await limiter.reset(['login:acct:x']);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(0);
    await fail(limiter, 'login:acct:x', 5);
    expect(await limiter.retryAfterSec(['login:acct:x'])).toBe(60);
  });

  it('reports the longest wait across several keys and isolates keys from each other', async () => {
    const { limiter } = make();
    await fail(limiter, 'login:acct:x', 5);
    expect(await limiter.retryAfterSec(['login:ip:1', 'login:acct:x'])).toBe(60);
    expect(await limiter.retryAfterSec(['login:ip:1', 'login:acct:y'])).toBe(0);
  });

  it('uses the per-IP policy (more lenient than per-account)', async () => {
    const { limiter } = make();
    await fail(limiter, 'login:ip:1', 19);
    expect(await limiter.retryAfterSec(['login:ip:1'])).toBe(0);
    await fail(limiter, 'login:ip:1', 1);
    expect(await limiter.retryAfterSec(['login:ip:1'])).toBe(60);
  });

  it('has bounded memory: never more than maxKeys entries, evicting the least recently used', async () => {
    const { limiter } = make(100);
    for (let i = 0; i < 5000; i++) await limiter.recordFailure([`login:ip:${i}`]);
    expect(limiter.size).toBeLessThanOrEqual(100);
    // The newest key survived, the oldest did not (its single failure is simply forgotten).
    await fail(limiter, 'login:ip:4999', 19);
    expect(await limiter.retryAfterSec(['login:ip:4999'])).toBe(60);
  });

  it('drops expired entries instead of keeping them forever', async () => {
    const { limiter, advance } = make(10);
    for (let i = 0; i < 10; i++) await limiter.recordFailure([`login:ip:${i}`]);
    advance(20 * 60_000);
    await limiter.recordFailure(['login:ip:fresh']);
    for (let i = 0; i < 10; i++) await limiter.retryAfterSec([`login:ip:${i}`]);
    expect(limiter.size).toBeLessThanOrEqual(2);
  });

  it('refuses a key with no policy instead of silently not limiting it', async () => {
    const { limiter } = make();
    await expect(limiter.recordFailure(['bogus:thing'])).rejects.toThrow(/No throttle policy/);
  });
});
