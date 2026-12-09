/**
 * ioredis connection construction and a start-up health check for BullMQ.
 *
 * BullMQ rules this file encodes:
 *  - Workers and blocking connections need `maxRetriesPerRequest: null` (otherwise BullMQ throws at startup).
 *  - A connection in subscriber mode cannot run normal commands, so subscribers get their own connection.
 *  - TLS is selected by the URL scheme: `rediss://` makes ioredis negotiate TLS.
 */
import { Redis, type RedisOptions } from 'ioredis';
import type { QueueLogger } from './types';
import { noopLogger } from './types';

export type RedisRole = 'producer' | 'worker' | 'subscriber' | 'publisher';

export function redisOptionsFor(role: RedisRole): RedisOptions {
  const blocking = role === 'worker' || role === 'subscriber';
  return {
    // Blocking/long-lived roles must retry forever; request/response roles fail fast so an HTTP request
    // does not hang when Redis is down.
    maxRetriesPerRequest: blocking ? null : 3,
    enableReadyCheck: true,
    retryStrategy: times => Math.min(times * 200, 5_000),
    connectionName: `arcwise-${role}`,
  };
}

/** Builds an ioredis client from REDIS_URL. Registers an 'error' handler so a Redis blip cannot crash the process. */
export function createRedisConnection(url: string, role: RedisRole, log: QueueLogger = noopLogger): Redis {
  const client = new Redis(url, redisOptionsFor(role));
  client.on('error', err => log.warn({ err, role }, 'redis connection error'));
  return client;
}

export interface RedisCheck {
  reachable: boolean;
  maxmemoryPolicy: string | null;
  warning: { code: 'UNREACHABLE' | 'EVICTION_POLICY' | 'POLICY_UNKNOWN'; message: string } | null;
}

interface ConfigReader {
  ping(): Promise<unknown>;
  config(action: 'GET', parameter: string): Promise<unknown>;
}

/**
 * BullMQ requires `maxmemory-policy noeviction`: with an evicting policy Redis may delete queue keys under
 * memory pressure and jobs silently vanish. Managed Redis often forbids CONFIG; that is reported as a
 * warning (cannot verify), never thrown.
 */
export async function checkRedis(connection: ConfigReader): Promise<RedisCheck> {
  try {
    await connection.ping();
  } catch (err) {
    return {
      reachable: false,
      maxmemoryPolicy: null,
      warning: { code: 'UNREACHABLE', message: `Redis is not reachable: ${err instanceof Error ? err.message : String(err)}` },
    };
  }
  let reply: unknown;
  try {
    reply = await connection.config('GET', 'maxmemory-policy');
  } catch (err) {
    return {
      reachable: true,
      maxmemoryPolicy: null,
      warning: {
        code: 'POLICY_UNKNOWN',
        message: `Could not read maxmemory-policy (CONFIG may be disabled on this provider: ${err instanceof Error ? err.message : String(err)}). BullMQ requires "noeviction"; verify it in the provider's console.`,
      },
    };
  }
  const policy = extractPolicy(reply);
  if (policy === null) {
    return {
      reachable: true,
      maxmemoryPolicy: null,
      warning: { code: 'POLICY_UNKNOWN', message: 'Redis returned no maxmemory-policy. BullMQ requires "noeviction"; verify it manually.' },
    };
  }
  if (policy !== 'noeviction') {
    return {
      reachable: true,
      maxmemoryPolicy: policy,
      warning: {
        code: 'EVICTION_POLICY',
        message: `maxmemory-policy is "${policy}" but BullMQ requires "noeviction"; queue keys could be evicted and jobs lost.`,
      },
    };
  }
  return { reachable: true, maxmemoryPolicy: policy, warning: null };
}

/** CONFIG GET returns ['maxmemory-policy', '<value>'] (RESP2) or a map (RESP3). */
function extractPolicy(reply: unknown): string | null {
  if (Array.isArray(reply)) {
    const i = reply.indexOf('maxmemory-policy');
    const v: unknown = i >= 0 ? reply[i + 1] : undefined;
    return typeof v === 'string' ? v : null;
  }
  if (typeof reply === 'object' && reply !== null) {
    const v = (reply as Record<string, unknown>)['maxmemory-policy'];
    return typeof v === 'string' ? v : null;
  }
  return null;
}
