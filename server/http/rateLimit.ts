/**
 * Rate limiting (audit S-10) on express-rate-limit v8.
 *
 * Keys come from `req.ip`, which Express derives AFTER applying the `trust proxy` setting. The lead applies Env TRUST_PROXY
 * (default 0): with 0 a client-supplied X-Forwarded-For is ignored, so it cannot choose its own rate-limit key (audit S-3).
 * State lives in memory (bounded: express-rate-limit's store drops expired windows) unless a Redis `sendCommand` is injected,
 * in which case counts are shared across processes through rate-limit-redis. The Redis path is exercised in tests only
 * against a fake command function, NOT a live Redis.
 */
import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Options, Store } from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import { AppError } from './errors';

export type RedisSendCommand = (...args: string[]) => Promise<boolean | number | string | (boolean | number | string)[]>;

export interface LimitSpec {
  windowMs: number;
  limit: number;
}

export interface RateLimitOptions {
  /** When set, counters are stored in Redis (rate-limit-redis) so limits hold across processes. */
  redis?: { sendCommand: RedisSendCommand };
  general?: Partial<LimitSpec>;
  auth?: Partial<LimitSpec>;
  analysisCreate?: Partial<LimitSpec>;
}

export const DEFAULT_LIMITS = {
  general: { windowMs: 60_000, limit: 300 },
  auth: { windowMs: 15 * 60_000, limit: 20 },
  analysisCreate: { windowMs: 60 * 60_000, limit: 10 },
} as const;

export interface RateLimiters {
  /** Every /api request, per IP. */
  general: RequestHandler;
  /** /auth/* (login, signup, OAuth): strict, per IP. */
  auth: RequestHandler;
  /** Creating an analysis: per signed-in user (falls back to IP). */
  analysisCreate: RequestHandler;
}

const clientIp = (req: Request): string => ipKeyGenerator(req.ip ?? '0.0.0.0');
const userOrIp = (req: Request): string => (req.user?.id ? `u:${req.user.id}` : `ip:${clientIp(req)}`);

export function createRateLimiters(opts: RateLimitOptions = {}): RateLimiters {
  const make = (name: string, spec: LimitSpec, key: (req: Request) => string): RequestHandler => {
    const store: Store | undefined = opts.redis
      ? new RedisStore({ sendCommand: opts.redis.sendCommand, prefix: `arcwise:rl:${name}:` })
      : undefined;
    const options: Partial<Options> = {
      windowMs: spec.windowMs,
      limit: spec.limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      identifier: name, // required by draft-8 headers; also keeps the limiters' counters apart
      keyGenerator: key,
      ...(store ? { store } : {}),
      // Standardised 429 body through the shared error handler. Retry-After comes from the resetTime express-rate-limit tracked.
      handler: (req, res, next) => {
        const info = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit;
        const resetMs = info?.resetTime ? info.resetTime.getTime() - Date.now() : spec.windowMs;
        const retryAfter = Math.max(1, Math.ceil(resetMs / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        next(new AppError('RATE_LIMITED', 'Too many requests. Wait a moment and try again.', { retryAfterSec: retryAfter }));
      },
    };
    return rateLimit(options);
  };
  return {
    general: make('general', { ...DEFAULT_LIMITS.general, ...opts.general }, clientIp),
    auth: make('auth', { ...DEFAULT_LIMITS.auth, ...opts.auth }, clientIp),
    analysisCreate: make('analysis', { ...DEFAULT_LIMITS.analysisCreate, ...opts.analysisCreate }, userOrIp),
  };
}

/**
 * Caps concurrent SSE connections per user (or per IP when anonymous). The slot is released when the response closes,
 * whatever the reason. Counts are per process; with several web processes the effective cap is max x processes.
 */
export function sseConnectionCap(max = 5): RequestHandler {
  const active = new Map<string, number>(); // entries are deleted at zero, so the map is bounded by live connections
  return (req, res, next) => {
    const key = userOrIp(req);
    const current = active.get(key) ?? 0;
    if (current >= max) {
      res.setHeader('Retry-After', '5');
      return next(new AppError('RATE_LIMITED', 'Too many open live connections. Close another tab and try again.'));
    }
    active.set(key, current + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const n = (active.get(key) ?? 1) - 1;
      if (n <= 0) active.delete(key);
      else active.set(key, n);
    };
    res.once('close', release);
    res.once('finish', release);
    next();
  };
}
