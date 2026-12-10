/**
 * Composition root. Builds, in order: env -> logger -> data layer (+ migrations) -> progress bus + queue -> services.
 *
 * Modes (decided by the environment, see .env.example):
 *  - embedded (no DATABASE_URL, no REDIS_URL): PGlite on disk, in-process queue and progress bus, ONE process that serves
 *    HTTP and runs jobs. Migrations run at startup. Queued jobs are re-enqueued and stale running jobs recovered.
 *  - production-shaped (DATABASE_URL + REDIS_URL): web processes enqueue/cancel through BullMQ and read progress from
 *    Redis pub/sub; worker processes (server/worker.ts) run jobs and the stale-job recovery loop. Migrations are run by
 *    `npm run db:migrate`, or at startup only when ARCWISE_MIGRATE_ON_START=1.
 *  - DATABASE_URL without REDIS_URL: Postgres with the in-process queue (single process). REDIS_URL without
 *    DATABASE_URL is rejected by loadEnv.
 *
 * The database is the source of truth for job state; Redis only carries "run job X" messages and progress events.
 */
import path from 'node:path';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { MemoryAttemptLimiter, type AttemptLimiter } from './authn';
import { ConfigError, describeEnv, loadEnv, type Env } from './config/env';
import type { ProgressBus } from './contracts/jobs';
import { createDatabase, openDataLayer, runMigrations, type DataLayer } from './db';
import { llmFromEnv, type Llm } from './engine/llm';
import { createLogger } from './http/logger';
import type { RateLimitOptions } from './http/rateLimit';
import { BullMqQueue } from './queue/bullmqQueue';
import { InMemoryQueue } from './queue/inMemoryQueue';
import { LocalProgressBus, RedisProgressBus } from './queue/progressBus';
import { recoverStaleJobs, startRecoveryLoop, type RecoveryLoop } from './queue/recovery';
import { createRedisConnection } from './queue/redis';
import { queueConfigFromEnv, type JobProcessor, type JobQueue, type QueueConfig } from './queue/types';
import { removeTempDir, trackedTempDirs } from './security/gitFetch';
import { createAnalysesService, type AnalysesService } from './services/analyses';
import { createAnalysisProcessor, type AnalysisJobDeps } from './services/analysisJob';
import { createCostService, type CostService } from './services/costEdits';
import { createEvaluationService, failInterruptedEvaluations, type CallerFactory, type EvaluationService } from './services/evaluation';
import { GithubTokenCache } from './services/github';

export type RuntimeRole = 'web' | 'worker';

export interface RuntimeOptions {
  /** web: serves HTTP (and runs jobs in-process in embedded mode). worker: runs jobs only (requires Redis + Postgres). */
  role: RuntimeRole;
  env?: Env;
  /** Raw environment used when `env` is not given (default process.env). Also read for ARCWISE_* runtime flags. */
  envSource?: Record<string, string | undefined>;
  /** PGlite directory (':memory:' in tests). Default ARCWISE_PGLITE_DIR or .data/pglite. */
  dataDir?: string;
  logger?: Logger;
  /** Server-wide model (tests pass a fake). Default: from env (Anthropic) or NullLlm. */
  llm?: Llm;
  /** Provider caller for replays (tests pass a fake). */
  callerFactory?: CallerFactory;
  /** fetch for outbound HTTP (OSV, GitHub API, OAuth). */
  fetchImpl?: typeof fetch;
  fixturesDir?: string;
  queueConfig?: Partial<QueueConfig>;
  rateLimits?: RateLimitOptions;
  attemptLimiter?: AttemptLimiter;
  jobHooks?: AnalysisJobDeps['hooks'];
  recoveryIntervalMs?: number;
  /** Force (true) or skip (false) migrations at startup. Default: always in PGlite mode, ARCWISE_MIGRATE_ON_START=1 otherwise. */
  migrate?: boolean;
}

export interface Runtime {
  env: Env;
  flags: { metricsToken: string | null };
  log: Logger;
  data: DataLayer;
  bus: ProgressBus;
  queue: JobQueue;
  /** Request/response Redis connection (readiness, rate-limit store). Null in embedded mode. */
  redis: Redis | null;
  llm: Llm;
  fetchImpl: typeof fetch;
  fixturesDir: string;
  rateLimits: RateLimitOptions;
  attemptLimiter: AttemptLimiter;
  githubTokens: GithubTokenCache;
  processor: JobProcessor;
  services: { analyses: AnalysesService; cost: CostService; evaluation: EvaluationService };
  startedAt: number;
  /** True when this process runs jobs itself (embedded mode). */
  inProcessWorker: boolean;
  startWorker(): Promise<void>;
  shutdown(): Promise<void>;
}

async function migrateProduction(env: Env, log: Logger): Promise<void> {
  const handle = await createDatabase({
    databaseUrl: env.DIRECT_URL ?? env.DATABASE_URL,
    poolMax: 1,
    logger: { error: (o, m) => log.error(o, m) },
  });
  try {
    await runMigrations(handle);
  } finally {
    await handle.close();
  }
}

export async function createRuntime(opts: RuntimeOptions): Promise<Runtime> {
  const source = opts.envSource ?? process.env;
  const env = opts.env ?? loadEnv(source);
  if (opts.role === 'worker' && (env.queueMode !== 'redis' || env.dbMode !== 'postgres')) {
    throw new ConfigError(
      'The worker process needs DATABASE_URL and REDIS_URL. Without them Arcwise runs in embedded mode, where the web process runs jobs itself: use `npm run dev` (or `npm start`).',
    );
  }
  const log = opts.logger ?? createLogger(env.LOG_LEVEL);
  log.info({ role: opts.role, ...describeEnv(env) }, 'starting');

  const data = await openDataLayer({
    databaseUrl: env.DATABASE_URL,
    poolMax: env.DB_POOL_MAX,
    dataDir: opts.dataDir ?? (source.ARCWISE_PGLITE_DIR?.trim() || undefined),
    logger: { error: (o, m) => log.error(o, m), info: (o, m) => log.info(o, m) },
    staleAfterMs: env.JOB_STALE_AFTER_MS,
  });
  try {
    const migrate = opts.migrate ?? (env.dbMode === 'pglite' || source.ARCWISE_MIGRATE_ON_START === '1');
    if (migrate) {
      if (env.dbMode === 'pglite') await runMigrations(data.handle);
      else await migrateProduction(env, log);
      log.info({ dbMode: env.dbMode }, 'migrations applied');
    }
  } catch (err) {
    await data.close();
    throw err;
  }

  const config = queueConfigFromEnv(env, opts.queueConfig);
  let bus: ProgressBus;
  let queue: JobQueue;
  let redis: Redis | null = null;
  if (env.queueMode === 'redis' && env.REDIS_URL) {
    const url = env.REDIS_URL;
    bus = new RedisProgressBus({
      publisher: createRedisConnection(url, 'publisher', log),
      createSubscriber: () => createRedisConnection(url, 'subscriber', log),
      log,
    });
    queue = new BullMqQueue({ store: data.jobs, bus, config, log, createConnection: role => createRedisConnection(url, role, log) });
    redis = createRedisConnection(url, 'producer', log);
  } else {
    bus = new LocalProgressBus(log);
    queue = new InMemoryQueue({ store: data.jobs, bus, config, log });
  }

  const llm = opts.llm ?? llmFromEnv();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const fixturesDir = opts.fixturesDir ?? path.resolve('fixtures');
  const processor = createAnalysisProcessor({ data, env, log, llm, fixturesDir, fetchImpl, hooks: opts.jobHooks });
  const services = {
    analyses: createAnalysesService({ data, queue, log, fixturesDir }),
    cost: createCostService({ data, llm }),
    evaluation: createEvaluationService({ data, log, llm, callerFactory: opts.callerFactory }),
  };
  const inProcessWorker = opts.role === 'worker' || env.queueMode === 'embedded';
  const rateLimits: RateLimitOptions = {
    ...(redis ? { redis: { sendCommand: (...args: string[]) => redis!.call(args[0], ...args.slice(1)) as Promise<number> } } : {}),
    ...opts.rateLimits,
  };

  let recovery: RecoveryLoop | null = null;
  let started = false;
  let shuttingDown: Promise<void> | null = null;

  const rt: Runtime = {
    env,
    flags: { metricsToken: source.ARCWISE_METRICS_TOKEN?.trim() || null },
    log,
    data,
    bus,
    queue,
    redis,
    llm,
    fetchImpl,
    fixturesDir,
    rateLimits,
    attemptLimiter: opts.attemptLimiter ?? new MemoryAttemptLimiter(),
    githubTokens: new GithubTokenCache(),
    processor,
    services,
    startedAt: Date.now(),
    inProcessWorker,

    async startWorker() {
      if (started) return;
      started = true;
      await queue.start(processor);
      const recoverOpts = { store: data.jobs, queue, bus, staleAfterMs: env.JOB_STALE_AFTER_MS, log };
      if (env.queueMode === 'embedded') {
        // One process owns every job here: experiments that were running died with the previous process.
        const interrupted = await failInterruptedEvaluations(data);
        if (interrupted) log.warn({ interrupted }, 'marked interrupted evaluations failed');
        const stale = await recoverStaleJobs(recoverOpts);
        if (stale.requeued.length) log.info({ recovered: stale.requeued.length }, 'recovered stale jobs from the database');
      }
      // The database is the source of truth for job state. The in-memory queue loses its jobs with the process, and a Redis
      // flush or failover can lose BullMQ's. Re-enqueue everything the database still says is queued. enqueue() is idempotent
      // (BullMQ ignores a second add with the same jobId), so every worker may do this at startup.
      let requeued = 0;
      for (const job of await data.jobs.findQueued(1000)) {
        const r = await queue.enqueue({ analysisId: job.id, userId: job.userId });
        if (!r.deduped) requeued++;
      }
      if (requeued) log.info({ requeued }, 'resumed queued jobs from the database');
      recovery = startRecoveryLoop({ ...recoverOpts, intervalMs: opts.recoveryIntervalMs ?? 15_000 });
      log.info({ queueMode: env.queueMode, concurrency: config.concurrency }, 'worker started');
    },

    shutdown() {
      shuttingDown ??= (async () => {
        log.info('shutting down');
        const step = async (name: string, fn: () => Promise<unknown>) => {
          try {
            await fn();
          } catch (err) {
            log.warn({ err, step: name }, 'shutdown step failed');
          }
        };
        await step('recovery', async () => recovery?.stop());
        await step('queue', () => queue.close());
        await step('evaluations', () =>
          Promise.race([services.evaluation.drain(), new Promise(resolve => setTimeout(resolve, 10_000).unref())]),
        );
        await step('bus', () => bus.close());
        await step('redis', async () => redis?.quit());
        await step('database', () => data.close());
        await step('temp', () => Promise.all(trackedTempDirs().map(d => removeTempDir(d))));
        log.info('shutdown complete');
      })();
      return shuttingDown;
    },
  };
  return rt;
}

/** Installs SIGTERM/SIGINT handlers that run `stop` once, then exit (forced after `deadlineMs`). */
export function onShutdownSignals(stop: () => Promise<void>, log: Logger, deadlineMs = 30_000): void {
  let stopping = false;
  const handler = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'signal received');
    const force = setTimeout(() => {
      log.error('shutdown deadline reached; exiting');
      process.exit(1);
    }, deadlineMs);
    force.unref();
    stop()
      .then(() => process.exit(0))
      .catch(err => {
        log.error({ err }, 'shutdown failed');
        process.exit(1);
      });
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}
