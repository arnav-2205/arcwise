/**
 * Attempt throttling for login/signup, behind an interface so a Redis-backed implementation can be injected.
 *
 * Keys are opaque namespaced strings such as `login:ip:<hash>`, `login:acct:<hash>`, `signup:ip:<hash>`. The in-memory
 * implementation is a sliding window of failure timestamps per key with escalating lockouts (60 s, 120 s, ... capped),
 * and BOUNDED memory: at most `maxKeys` entries (least-recently-used evicted first) and idle entries expire (audit S-10).
 *
 * Trade-off (documented in the notes): a per-account lockout lets an attacker lock a known victim out for a few
 * minutes. It is capped and short on purpose; the per-IP limit is the primary brake against password spraying.
 */
export interface AttemptLimiter {
  /** Seconds the caller must wait before another attempt (0 = allowed). Considers every key; returns the longest wait. */
  retryAfterSec(keys: readonly string[]): Promise<number>;
  recordFailure(keys: readonly string[]): Promise<void>;
  /** Clears failure history (after a successful login). Lockout strikes are cleared as well. */
  reset(keys: readonly string[]): Promise<void>;
}

export interface BucketPolicy {
  /** Failures allowed inside the window before a lockout starts. */
  maxFailures: number;
  windowMs: number;
  /** First lockout duration; doubles with every further lockout while the entry is alive. */
  lockoutBaseMs: number;
  lockoutMaxMs: number;
}

export type PolicyTable = Record<string, BucketPolicy>;

export const DEFAULT_POLICIES: PolicyTable = {
  'login:ip': { maxFailures: 20, windowMs: 15 * 60_000, lockoutBaseMs: 60_000, lockoutMaxMs: 15 * 60_000 },
  'login:acct': { maxFailures: 5, windowMs: 15 * 60_000, lockoutBaseMs: 60_000, lockoutMaxMs: 15 * 60_000 },
  'signup:ip': { maxFailures: 10, windowMs: 60 * 60_000, lockoutBaseMs: 5 * 60_000, lockoutMaxMs: 60 * 60_000 },
};

interface Entry {
  failures: number[];
  strikes: number;
  lockedUntil: number;
  /** Time after which the entry carries no information and may be dropped. */
  expiresAt: number;
}

export interface MemoryThrottleOptions {
  policies?: PolicyTable;
  maxKeys?: number;
  now?: () => number;
}

export class MemoryAttemptLimiter implements AttemptLimiter {
  private readonly entries = new Map<string, Entry>(); // Map iteration order = insertion order; re-inserting makes it an LRU
  private readonly policies: PolicyTable;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: MemoryThrottleOptions = {}) {
    this.policies = opts.policies ?? DEFAULT_POLICIES;
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  private policyFor(key: string): BucketPolicy {
    const p = this.policies[key.split(':').slice(0, 2).join(':')];
    if (!p) throw new Error(`No throttle policy for key "${key}"`);
    return p;
  }

  private live(key: string): Entry | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return e;
  }

  async retryAfterSec(keys: readonly string[]): Promise<number> {
    const t = this.now();
    let wait = 0;
    for (const key of keys) {
      const e = this.live(key);
      if (e && e.lockedUntil > t) wait = Math.max(wait, Math.ceil((e.lockedUntil - t) / 1000));
    }
    return wait;
  }

  async recordFailure(keys: readonly string[]): Promise<void> {
    const t = this.now();
    for (const key of keys) {
      const p = this.policyFor(key);
      const e = this.live(key) ?? { failures: [], strikes: 0, lockedUntil: 0, expiresAt: 0 };
      e.failures = e.failures.filter(ts => t - ts < p.windowMs);
      e.failures.push(t);
      if (e.failures.length >= p.maxFailures && e.lockedUntil <= t) {
        e.lockedUntil = t + Math.min(p.lockoutMaxMs, p.lockoutBaseMs * 2 ** e.strikes);
        e.strikes++;
        e.failures = []; // a fresh window starts once the lockout ends
      }
      e.expiresAt = Math.max(e.lockedUntil, t) + p.windowMs; // strikes are remembered for one window after the lockout ends
      this.entries.delete(key);
      this.entries.set(key, e);
    }
    this.evict();
  }

  async reset(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.entries.delete(key);
  }

  private evict(): void {
    if (this.entries.size <= this.maxKeys) return;
    const t = this.now();
    for (const [k, e] of this.entries) {
      if (e.expiresAt <= t) this.entries.delete(k);
    }
    // Still over: drop least recently used.
    for (const k of this.entries.keys()) {
      if (this.entries.size <= this.maxKeys) break;
      this.entries.delete(k);
    }
  }
}
