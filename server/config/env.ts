/**
 * Environment configuration: parsed and validated once, at startup, with zod.
 * Fail fast with a readable message instead of crashing later on `undefined`.
 */
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['0', '1', 'true', 'false'])
    .optional()
    .transform(v => (v === undefined ? def : v === '1' || v === 'true'));
const int = (def: number, min: number, max: number) =>
  z.coerce
    .number()
    .int()
    .min(min)
    .max(max)
    .optional()
    .transform(v => v ?? def);
const optionalUrl = z
  .string()
  .optional()
  .transform(v => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(3000, 1, 65535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /** Pooled Neon connection string (host contains "-pooler"). Unset => embedded PGlite for local development. */
  DATABASE_URL: optionalUrl,
  /** Direct (non-pooled) connection used only for migrations. Falls back to DATABASE_URL. */
  DIRECT_URL: optionalUrl,
  DB_POOL_MAX: int(10, 1, 100),
  /** Unset => in-process queue (single-process development). Set => BullMQ with separate worker processes. */
  REDIS_URL: optionalUrl,

  /** Number of reverse-proxy hops to trust for X-Forwarded-For. 0 = none (the safe default). */
  TRUST_PROXY: int(0, 0, 10),
  ARCWISE_BASE_URL: optionalUrl,
  ARCWISE_SESSION_SECRET: z.string().optional(),
  ARCWISE_ENCRYPTION_KEY: z.string().optional(),
  ARCWISE_GUEST: bool(false),

  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),
  ARCWISE_MODEL_DEEP: z.string().optional(),
  ARCWISE_MODEL_BULK: z.string().optional(),

  // Repository limits (untrusted input: these are enforced, not advisory)
  ARCWISE_MAX_FILES: int(20_000, 1, 200_000),
  ARCWISE_MAX_REPO_MB: int(500, 1, 5_000),
  ARCWISE_MAX_FILE_KB: int(1_000, 1, 10_000),
  ARCWISE_CLONE_TIMEOUT_SEC: int(120, 5, 1_800),

  // Workers
  WORKER_CONCURRENCY: int(2, 1, 32),
  JOB_TIMEOUT_MIN: int(15, 1, 240),
  JOB_MAX_ATTEMPTS: int(3, 1, 10),
  JOB_BACKOFF_BASE_MS: int(2_000, 100, 600_000),
  JOB_HEARTBEAT_MS: int(5_000, 500, 60_000),
  JOB_STALE_AFTER_MS: int(30_000, 2_000, 3_600_000),
});

export type Env = z.infer<typeof schema> & {
  isProd: boolean;
  /** 'redis' when REDIS_URL is set, else 'embedded'. */
  queueMode: 'redis' | 'embedded';
  /** 'postgres' when DATABASE_URL is set, else 'pglite'. */
  dbMode: 'postgres' | 'pglite';
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(i => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new ConfigError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const e = parsed.data;
  const isProd = e.NODE_ENV === 'production';
  const problems: string[] = [];
  if (e.REDIS_URL && !e.DATABASE_URL)
    problems.push('REDIS_URL requires DATABASE_URL: separate worker processes cannot share an embedded database.');
  if (e.REDIS_URL && !/^rediss?:\/\//.test(e.REDIS_URL)) problems.push('REDIS_URL must start with redis:// or rediss://.');
  if (e.DATABASE_URL && !/^postgres(ql)?:\/\//.test(e.DATABASE_URL))
    problems.push('DATABASE_URL must be a postgres:// or postgresql:// connection string.');
  if (isProd && (!e.ARCWISE_SESSION_SECRET || e.ARCWISE_SESSION_SECRET.length < 32))
    problems.push('ARCWISE_SESSION_SECRET must be at least 32 characters in production.');
  if (e.ARCWISE_ENCRYPTION_KEY && !/^[0-9a-f]{64}$/i.test(e.ARCWISE_ENCRYPTION_KEY))
    problems.push('ARCWISE_ENCRYPTION_KEY must be 64 hex characters (32 bytes).');
  if (isProd && e.ARCWISE_GUEST) problems.push('ARCWISE_GUEST must not be enabled in production.');
  if (problems.length) throw new ConfigError(`Invalid environment configuration:\n${problems.map(p => `  - ${p}`).join('\n')}`);
  return { ...e, isProd, queueMode: e.REDIS_URL ? 'redis' : 'embedded', dbMode: e.DATABASE_URL ? 'postgres' : 'pglite' };
}

/** Safe-to-log summary: never includes a secret or a connection string with credentials. */
export function describeEnv(env: Env) {
  return {
    nodeEnv: env.NODE_ENV,
    port: env.PORT,
    dbMode: env.dbMode,
    queueMode: env.queueMode,
    trustProxyHops: env.TRUST_PROXY,
    workerConcurrency: env.WORKER_CONCURRENCY,
    limits: {
      files: env.ARCWISE_MAX_FILES,
      repoMb: env.ARCWISE_MAX_REPO_MB,
      fileKb: env.ARCWISE_MAX_FILE_KB,
      cloneTimeoutSec: env.ARCWISE_CLONE_TIMEOUT_SEC,
    },
    llmConfigured: !!(env.ANTHROPIC_API_KEY && env.ARCWISE_MODEL_DEEP && env.ARCWISE_MODEL_BULK),
    githubOAuth: !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
  };
}
