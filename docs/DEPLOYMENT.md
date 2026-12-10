# Deployment

Arcwise is deployed as **plain Node.js processes**: one or more web processes and one or more worker processes, a
PostgreSQL database (Neon is the target) and a Redis instance. Docker is not used. The `Dockerfile` and
`docker-compose.yml` in the repository root are legacy files from the earlier single-process version; they were never
built or tested for this architecture, are left untouched, and must not be used.

> **Unverified.** Production-shaped mode has never been run against a real Postgres server or Redis. Everything below
> follows the code; the steps marked "you" are for the operator to perform. See section 10 for the full list.

## 1. What you need

| Piece      | Requirement                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Node.js    | 22 or newer (`engines` in `package.json`); `process.loadEnvFile` and top-level `await` are used                              |
| git        | on the `PATH` of every **worker** process (and of the web process for `/api/branches`)                                       |
| PostgreSQL | Neon (pooled + direct connection strings) or any PostgreSQL that runs the generated SQL                                      |
| Redis      | Lua scripting (`EVAL`), blocking commands, persistent TCP connections and `maxmemory-policy noeviction` (section 5)          |
| Disk       | temporary space for clones, up to `ARCWISE_MAX_REPO_MB` (default 500 MB) per concurrent job                                  |
| Network    | outbound HTTPS to github.com; to `api.osv.dev` for dependency advisories; to the Anthropic API only if a model is configured |

## 2. Hosting options

Any host that can run two long-lived Node 22 processes from the same build works: a virtual machine with a process
manager (systemd, pm2), or a platform-as-a-service with separate "web" and "worker" process types. Requirements that
rule some platforms out:

- The web process must keep **long-lived HTTP connections** open (server-sent events, up to 10 minutes per stream). Request-timeout-limited serverless functions are not suitable.
- The worker needs **git, a writable temp directory and minutes of CPU** per job (`JOB_TIMEOUT_MIN`, default 15).
- Both processes need a **persistent TCP connection to Redis** (BullMQ).

Process commands (from `package.json`):

```bash
npm ci
npm run build              # Next.js production build (needed by the web process)
npm run db:migrate         # once per release, before starting new processes
npm run start:web          # cross-env NODE_ENV=production tsx server/index.ts
npm run start:worker       # cross-env NODE_ENV=production tsx server/worker.ts   (one or more)
```

The server is TypeScript executed by `tsx` at runtime; there is no compiled server artefact (audit R-9). `typescript`
and `tsx` are therefore needed at runtime (`typescript` is a production dependency; `tsx` and `cross-env` are dev
dependencies, so do **not** install with `--omit=dev` unless you change the start commands).

Scaling: run more worker processes to raise throughput (each runs `WORKER_CONCURRENCY` jobs). More web processes are
possible behind a load balancer; note that the login throttle, the expensive-action limiter, the SSE connection cap and
quality-gate replay progress are per process (see `docs/SECURITY.md`).

## 3. Environment variables

Validated at startup by `server/config/env.ts`; a bad value stops the process with a readable message. `.env` in the
working directory is loaded if present. The template is `.env.example`.

| Variable                                                        | Default        | Purpose                                                                                                                         |
| --------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                      | `development`  | `production` enables Secure `__Host-` cookies, HSTS, the session-secret requirement, and closes `/metrics` without a token      |
| `PORT`                                                          | `3000`         | HTTP port of the web process                                                                                                    |
| `LOG_LEVEL`                                                     | `info`         | pino level (`fatal` … `trace`, `silent`)                                                                                        |
| `DATABASE_URL`                                                  | unset          | **Pooled** Postgres URL (`postgres://` or `postgresql://`). Unset = embedded PGlite                                             |
| `DIRECT_URL`                                                    | unset          | **Non-pooled** URL for migrations; falls back to `DATABASE_URL`                                                                 |
| `DB_POOL_MAX`                                                   | `10`           | Pool size per process (1 to 100)                                                                                                |
| `ARCWISE_PGLITE_DIR`                                            | `.data/pglite` | PGlite directory in embedded mode (read directly, not part of the zod schema)                                                   |
| `ARCWISE_MIGRATE_ON_START`                                      | `0`            | `1` = a Postgres-backed process applies migrations at startup using `DIRECT_URL`                                                |
| `REDIS_URL`                                                     | unset          | `redis://` or `rediss://` (TLS). Set = BullMQ + Redis pub/sub + Redis rate-limit store. Requires `DATABASE_URL`                 |
| `TRUST_PROXY`                                                   | `0`            | Number of reverse-proxy hops to trust for `X-Forwarded-For` (0 to 10). Set to your real hop count                               |
| `ARCWISE_BASE_URL`                                              | unset          | Public URL: OAuth callback base and an extra accepted origin for the same-origin check. Required for GitHub OAuth in production |
| `ARCWISE_SESSION_SECRET`                                        | unset          | **Required in production**, at least 32 characters (HMAC for OAuth state and IP hashes)                                         |
| `ARCWISE_ENCRYPTION_KEY`                                        | unset          | 64 hex characters (32 bytes). Enables saving users' provider keys (AES-256-GCM)                                                 |
| `ARCWISE_GUEST`                                                 | `0`            | Guest sign-in; refused in production                                                                                            |
| `ARCWISE_METRICS_TOKEN`                                         | unset          | Bearer token for `/metrics`; without it `/metrics` is 404 in production                                                         |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                      | unset          | GitHub OAuth App; callback `<ARCWISE_BASE_URL>/auth/github/callback`                                                            |
| `ANTHROPIC_API_KEY`, `ARCWISE_MODEL_DEEP`, `ARCWISE_MODEL_BULK` | unset          | Optional model; all three needed. Still used only for analyses with user consent                                                |
| `ARCWISE_MAX_FILES`                                             | `20000`        | Repository file limit (enforced during the clone and the walk)                                                                  |
| `ARCWISE_MAX_REPO_MB`                                           | `500`          | Repository size limit                                                                                                           |
| `ARCWISE_MAX_FILE_KB`                                           | `1000`         | Per-file size limit                                                                                                             |
| `ARCWISE_CLONE_TIMEOUT_SEC`                                     | `120`          | Clone timeout (5 to 1,800)                                                                                                      |
| `WORKER_CONCURRENCY`                                            | `2`            | Jobs per worker process (1 to 32)                                                                                               |
| `JOB_TIMEOUT_MIN`                                               | `15`           | Per-attempt time limit                                                                                                          |
| `JOB_MAX_ATTEMPTS`                                              | `3`            | Attempts before a retryable failure becomes final                                                                               |
| `JOB_BACKOFF_BASE_MS`                                           | `2000`         | Retry backoff base (`base x 2^(attempt-1)`, jitter only shortens)                                                               |
| `JOB_HEARTBEAT_MS`                                              | `5000`         | Worker heartbeat and cancel-poll interval                                                                                       |
| `JOB_STALE_AFTER_MS`                                            | `30000`        | A running job with an older heartbeat is requeued by the recovery loop                                                          |

Startup rejects: `REDIS_URL` without `DATABASE_URL`; a non-Postgres `DATABASE_URL`; a non-Redis `REDIS_URL`; a short session
secret in production; a malformed encryption key; guest mode in production. The worker refuses to start without both
`DATABASE_URL` and `REDIS_URL`.

Generate secrets with, for example, `openssl rand -hex 32` (encryption key) and `openssl rand -base64 48` (session secret).
Keep the encryption key stable: rotating it makes saved provider keys undecryptable (users are asked to enter them again).

## 4. Neon setup (you perform these steps)

Nothing here has been done by the project; no Neon project exists for it.

1. Create a Neon project and database in the region closest to your hosts.
2. From the Neon console copy two connection strings for the same role and database:
   - the **pooled** string (host contains `-pooler`) → `DATABASE_URL`;
   - the **direct** string (no `-pooler`) → `DIRECT_URL`.
     Keep `?sslmode=require` on both; `server/db/client.ts` turns it into verified TLS.
3. Put both in the host's secret store (never commit `.env`).
4. Run `npm run db:migrate` from a machine that can reach Neon. Expected output: `Migrations applied (…).` A second run is a no-op.
5. Optional: import data from the old JSON store with `npm run db:migrate:legacy -- --dry-run --data-dir .data`, then without `--dry-run` (see `docs/DATABASE_SCHEMA.md`).
6. Check `GET /ready` on a web process: `"database": "ok"`.

Recommended before the first real deploy (not done): run the DB test suites against a scratch Neon branch to verify TLS,
PgBouncer behaviour and the concurrent-claim logic on real connections.

## 5. Redis and BullMQ (you perform these steps)

BullMQ needs Lua scripting (`EVAL`), blocking commands, a persistent TCP connection and **`maxmemory-policy noeviction`**
(with an evicting policy Redis may delete queue keys under memory pressure). Not every hosted or serverless Redis supports this:

- HTTP/REST-only Redis APIs cannot be used at all.
- Some serverless Redis offerings work over TCP but bill per command, and BullMQ issues commands continuously while idle; check the pricing model.
- Managed Redis often disables `CONFIG`. `checkRedis` (`server/queue/redis.ts`) then reports a `POLICY_UNKNOWN` warning (visible in `/ready` as `ok (warning: POLICY_UNKNOWN)`); confirm `noeviction` in the provider's console.

Steps: provision a Redis with the properties above, set `maxmemory-policy noeviction`, use `rediss://` for TLS, set
`REDIS_URL` on every web and worker process, and check `/ready` shows `"redis": "ok"`.

The database is the source of truth for job state. If Redis is flushed or replaced, no results are lost: the worker's
recovery loop requeues stale running jobs, and every worker re-enqueues the jobs the database still lists as `queued` when it
starts (`startWorker` in `server/runtime.ts`; BullMQ ignores a second add with the same job id, so this is safe to repeat). That
startup re-enqueue has been exercised in embedded mode only; against a real Redis it is UNVERIFIED. A flush while workers are
already running is picked up at the next worker restart, not continuously.

Queue names: `arcwise-analysis` (jobs) and `arcwise-analysis-dead` (dead letters, retained for inspection). Cancel
messages use the pub/sub channel `arcwise:cancel`.

## 6. Migrations in a release

1. `npm run db:migrate` with `DIRECT_URL` set, **before** starting the new web and worker processes.
2. Start the new processes; stop the old ones (section 8).

Alternatively set `ARCWISE_MIGRATE_ON_START=1` on exactly one process. Migrations are forward-only (no down migrations).
Write schema changes so that the previous release still works against the new schema (add columns as nullable, backfill,
then tighten in a later release); otherwise a rollback requires a database restore.

## 7. Health, readiness and metrics

| Endpoint   | Use                                                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/health`  | Liveness: the process is up. Never checks dependencies                                                                                               |
| `/ready`   | Readiness: `select 1` on the database, and Redis reachability plus eviction policy when configured. `503` when not ready                             |
| `/metrics` | Prometheus text: analyses by status (`arcwise_jobs`), `process_uptime_seconds`, `arcwise_queue_mode`. Requires `ARCWISE_METRICS_TOKEN` in production |

The worker serves no HTTP, so it has no health endpoint; monitor it through its logs (`worker started`, `job failed`,
`requeued stale job`), the `arcwise_jobs{status="running"}` gauge, and stuck jobs (running with an old heartbeat).

Logs are JSON lines (pino) with a `requestId` per HTTP request and `analysisId`/`attempt` per job. Secret-bearing fields are
redacted at the logger (`server/http/logger.ts`).

## 8. Graceful shutdown and rolling restarts

Both processes handle SIGTERM and SIGINT once (`onShutdownSignals` in `server/runtime.ts`):

- **Web**: stops accepting connections, closes idle connections, closes the rest (including SSE streams) after 5 s, then shuts down the runtime. Forced exit after 30 s. SSE clients reconnect (`retry:`) to another process and get a fresh snapshot.
- **Worker**: stops taking jobs; in-flight jobs are aborted with reason `shutdown` and put back to `queued` (not counted as a failure). Forced exit after `JOB_TIMEOUT_MIN` minutes + 30 s. Give the worker a stop timeout of at least that long in your process manager.
- Then: recovery loop, queue, evaluation drain (up to 10 s), progress bus, Redis, database, temporary clone directories.

Quality-gate replays run inside the web process; a web restart interrupts them (in embedded mode they are marked failed at the
next start).

## 9. Backups and rollback

- **Database**: use your Postgres provider's backups. On Neon, point-in-time restore and branches are the usual tools; check what your plan retains. Test a restore before you rely on it. Not exercised by this project.
- **Redis**: needs no backup (transport only).
- **Application rollback**: redeploy the previous build and restart web and workers. Safe only if the schema is backward compatible with that build (section 6); otherwise restore the database from a backup or branch taken before the migration.
- **Secrets**: back up `ARCWISE_ENCRYPTION_KEY` securely; losing it makes saved provider keys unusable (users can re-enter them).

## 10. What is unverified

- Any run against a real Postgres server (Neon), including TLS, PgBouncer and the migrator path.
- Any run against a real Redis: BullMQ delivery, stalled-job redelivery, retention, graceful close with active jobs, Redis-backed rate limits.
- Two-process operation (`start:web` + `start:worker`) end to end.
- Real GitHub clone and OAuth, OSV lookups, Anthropic calls, provider replays.
- Shutdown logging under `tsx watch` on Windows.
- The CI workflow (`.github/workflows/ci.yml`), which has not run yet.
- Any specific hosting provider.
