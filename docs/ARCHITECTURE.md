# Architecture

This document describes the system as it exists in the code on this branch. Where behaviour has only been exercised in
embedded mode (PGlite + in-process queue), it says so. Mermaid diagrams were checked by reading; they were not rendered.

## 1. Components

| Component        | Files                                                                                             | Responsibility                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration    | `server/config/env.ts`                                                                            | zod-validated environment, derived `dbMode` (`postgres`/`pglite`) and `queueMode` (`redis`/`embedded`), cross-field checks, safe-to-log summary         |
| Composition root | `server/runtime.ts`                                                                               | Builds logger, data layer (and runs migrations), progress bus, queue, services; starts the worker loop; graceful shutdown                               |
| Web process      | `server/index.ts`                                                                                 | Runtime + Express app + Next.js request handler; in embedded mode also runs jobs                                                                        |
| Worker process   | `server/worker.ts`                                                                                | Runtime with role `worker`; refuses to start without `DATABASE_URL` and `REDIS_URL`                                                                     |
| HTTP app         | `server/routes/index.ts`, `server/routes/api.ts`, `server/routes/auth.ts`, `server/routes/ops.ts` | Middleware order, JSON API, auth routes, health/ready/metrics                                                                                           |
| HTTP utilities   | `server/http/`                                                                                    | Request id, redacting pino logger, error model, zod validation, security headers, same-origin check, rate limits                                        |
| Auth             | `server/authn/`                                                                                   | scrypt passwords, server-side sessions, attempt throttling, signup/login/logout, GitHub OAuth                                                           |
| Services         | `server/services/`                                                                                | Analysis lifecycle, job processor, cost edits, quality-gate runs, GitHub repo listing, mapping between relational rows and the UI's `Analysis` document |
| Engine           | `server/engine/`                                                                                  | Pipeline, source loading, AST analysis, risk rules, LLM cost detection, quality gate statistics                                                         |
| Security         | `server/security/`                                                                                | Repo URL/ref parsing, hardened git, path containment, rule engine, redaction                                                                            |
| Queue            | `server/queue/`                                                                                   | Job lifecycle (`runJob.ts`), in-memory and BullMQ queues, progress bus, recovery, SSE                                                                   |
| Data layer       | `server/db/`, `drizzle/`                                                                          | Drizzle schema (19 tables), node-postgres or PGlite driver, migrations, repositories                                                                    |
| Contracts        | `server/contracts/`                                                                               | Interfaces shared between layers (`JobStateStore`, `ProgressBus`, `AuthStore`, analysis and evaluation types)                                           |
| Frontend         | `app/`, `components/`, `lib/`                                                                     | Next.js pages, workspace, clustered graph, labels, API client                                                                                           |

## 2. Run modes

Decided once at startup by `loadEnv` in `server/config/env.ts`:

| `DATABASE_URL` | `REDIS_URL` | Mode                     | Processes                                                | Queue / bus                                  | Verified?                            |
| -------------- | ----------- | ------------------------ | -------------------------------------------------------- | -------------------------------------------- | ------------------------------------ |
| unset          | unset       | embedded                 | one (`npm run dev` / `npm start`)                        | `InMemoryQueue` + `LocalProgressBus`, PGlite | yes (integration tests, curl run)    |
| set            | unset       | Postgres, single process | one                                                      | `InMemoryQueue` + `LocalProgressBus`         | no (no Postgres server available)    |
| set            | set         | production-shaped        | web (`start:web`) + one or more workers (`start:worker`) | `BullMqQueue` + `RedisProgressBus`           | no (no Postgres or Redis available)  |
| unset          | set         | rejected at startup      | none                                                     | none                                         | yes (`tests/foundation/env.test.ts`) |

Migrations: PGlite always migrates at startup. Postgres migrates at startup only when `ARCWISE_MIGRATE_ON_START=1`
(using `DIRECT_URL`); otherwise run `npm run db:migrate` during deploy.

```mermaid
flowchart TB
  subgraph Embedded["Embedded mode (one process)"]
    E1["server/index.ts<br/>Express + Next.js"] --> E2["InMemoryQueue"]
    E2 --> E3["runJob + analysis processor"]
    E3 --> E4[("PGlite<br/>.data/pglite")]
    E3 --> E5["LocalProgressBus"]
    E5 --> E1
  end
  subgraph Prod["Production-shaped mode"]
    W["Web: server/index.ts"] -->|"BullMQ add"| R[("Redis")]
    R -->|"BullMQ deliver"| K["Worker: server/worker.ts"]
    K -->|"PUBLISH progress"| R
    R -->|"SUBSCRIBE"| W
    W --> P[("Postgres (Neon pooled URL)")]
    K --> P
  end
```

## 3. Request flow

`buildApp` in `server/routes/index.ts` installs middleware in this order:

1. `trust proxy` set to `TRUST_PROXY` (default 0: `X-Forwarded-For` is ignored).
2. `requestId()` (sets `X-Request-Id`) and a pino child logger per request.
3. `securityHeaders()` (helmet CSP, HSTS in production, Permissions-Policy, COOP/CORP) and `noCors()`.
4. `requireSameOrigin()` on every POST/PUT/PATCH/DELETE, including `/auth`.
5. `/health`, `/ready`, `/metrics` (no session needed).
6. `authenticate()` resolves the session cookie to `req.user`.
7. `/auth` router (per-IP limiter on POST, JSON body limit 10 KB).
8. `/api/v1` and `/api`: ops routes again, then the API router (general limiter, JSON body limit 25 MB, `requireUser()` after the public routes).
9. JSON 404 for unknown `/api` and `/auth` paths; everything else goes to Next.js (`server/index.ts`).
10. `errorHandler` turns every error into `{ "error": { "code", "message", "requestId", "details?" } }`.

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as Web (Express)
  participant D as Database
  participant Q as Queue
  participant K as Worker (runJob)
  participant S as Progress bus
  B->>W: POST /api/analyses {fixture or repoUrl, consentSendToLlm}
  W->>W: same-origin check, session, rate limit, zod validation
  W->>D: insert repository + analysis (status queued), consent in llm_usage, audit event
  W->>Q: enqueue {analysisId, userId}
  W-->>B: 202 {id, created: true}
  B->>W: GET /api/analyses/:id/events (SSE)
  W->>S: subscribe(analysisId)
  W->>D: read job snapshot
  W-->>B: snapshot frame
  Q->>K: deliver job
  K->>D: claim (UPDATE ... WHERE status = 'queued')
  K->>S: publish running
  S-->>W: event
  W-->>B: progress frame
  K->>K: clone, parse, map, explain, risk, cost
  K->>D: saveAnalysisResults (one transaction)
  K->>D: complete
  K->>S: publish completed
  W-->>B: final frame, stream ends
  B->>W: GET /api/analyses/:id
  W->>D: read rows, assemble Analysis document
  W-->>B: 200 Analysis
```

## 4. Job lifecycle

The database row in `analyses` is the job record (`status`, `attempts`, `seq`, `stages`, `cancel_requested`,
`heartbeat_at`, `worker_id`, error fields). Every transition is one conditional `UPDATE ... WHERE id = $1 AND status = <expected> RETURNING`
(`server/db/repositories/jobs.ts`). `runJob` in `server/queue/runJob.ts` is the only implementation of the lifecycle; the
queues only schedule and deliver.

```mermaid
stateDiagram-v2
  [*] --> queued: create
  queued --> running: claim (attempts + 1)
  queued --> cancelled: cancel while queued
  running --> completed: processor returns
  running --> queued: retryable failure and attempts below JOB_MAX_ATTEMPTS
  running --> queued: worker shutdown (always released)
  running --> queued: stale heartbeat (recovery loop)
  running --> failed: non-retryable failure or attempts exhausted
  running --> failed: timeout with attempts exhausted
  running --> cancelled: cancel requested (abort signal)
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

- **Heartbeat and cancel poll.** While running, the worker writes `heartbeat_at` every `JOB_HEARTBEAT_MS` (default 5 s) and checks `cancel_requested`.
- **Timeout.** `JOB_TIMEOUT_MIN` (default 15) aborts the processor with reason `timeout`; retried by the normal policy.
- **Retries.** `classifyError` in `server/queue/errors.ts` decides retryability; `server/services/analysisJob.ts` maps pipeline failures first: `AppError` with status 500 or more becomes retryable `UPSTREAM_FAILED`; other `AppError`s become non-retryable `LIMIT_EXCEEDED` or `SOURCE_REJECTED`; `TypeError`, `RangeError`, `ReferenceError` and `SyntaxError` become non-retryable `PIPELINE_ERROR`; unknown errors are retried. Backoff is `JOB_BACKOFF_BASE_MS x 2^(attempt-1)` with jitter that only shortens (`server/queue/backoff.ts`).
- **Dead letters.** In memory, `InMemoryQueue.deadLetters()` (capped at 1,000, lost on restart). With BullMQ, the queue `arcwise-analysis-dead`.
- **Stale recovery.** `startRecoveryLoop` runs every 15 s in whichever process runs jobs; a running job whose heartbeat is older than `JOB_STALE_AFTER_MS` (default 30 s) is put back to `queued` and re-enqueued.
- **Restart.** In embedded mode `startWorker` also marks interrupted quality-gate experiments failed and recovers stale jobs. In every mode `startWorker` re-enqueues each `queued` job from the database (`findQueued`), because the in-memory queue (and possibly a flushed Redis) lost them; enqueue is idempotent. Verified in embedded mode only.
- **No double execution.** Only a `queued` row can be claimed, so two processors cannot both claim one job. If a processor ignores its abort signal for longer than `abortGraceMs` (default 10 s), `runJob` stops waiting and a retry could overlap with it; processors must honour `ctx.signal`.

## 5. Data flow inside one job

`createAnalysisProcessor` (`server/services/analysisJob.ts`):

1. Reads the analysis with the owner's id, including the consent flag from `analyses.llm_usage`.
2. Picks the model: the server `Llm` only if consent is true **and** the server has a key; otherwise `NullLlm`.
3. Loads the source: `loadFixture` for samples, `loadGithub` for GitHub (hardened clone with the `ARCWISE_MAX_*` limits).
4. Runs `runPipeline` (`server/engine/pipeline.ts`), stage by stage (`clone`, `parse`, `map`, `explain`, `risk`, `cost`, `assemble`), reporting stages through `ctx.report` at most every 100 ms and stopping between stages when aborted.
5. Persists everything with `saveAnalysisResults` in one transaction. A retry deletes the previous attempt's child rows first, so a retried job never duplicates rows (asserted in `tests/integration/app.test.ts`).
6. Always calls `RepoSource.cleanup()` to delete the temporary clone.

What is redacted before storage: stored source snapshots (`redactSecrets`), call-site and prompt text (`redactDeep`/`redactForLlm`). Raw call arguments are never kept.

Reading a result: `GET /api/analyses/:id` assembles the UI's `Analysis` document from the relational rows (`server/services/assembler.ts`, `server/services/legacyMap.ts`). Paged readers for large repositories exist alongside it (`/files`, `/edges`, `/graph`).

## 6. Failure, retry and cancel semantics

| Situation                                      | What happens                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Repository over `ARCWISE_MAX_FILES` / `_MB`    | Clone killed (live poll) or walk rejects; `422` `AppError` becomes non-retryable `LIMIT_EXCEEDED`; one attempt only (integration test) |
| Clone timeout or `git` failure                 | `502` `AppError` becomes retryable `UPSTREAM_FAILED`                                                                                   |
| Bug in pipeline code (`TypeError` and similar) | Non-retryable `PIPELINE_ERROR`, so LLM budget is not re-spent                                                                          |
| Transient error after results were persisted   | Retried; the re-save replaces rows (integration test: attempt 2 completes with identical row counts)                                   |
| `POST /api/analyses/:id/cancel` while queued   | Row becomes `cancelled` immediately and the job is removed from the queue                                                              |
| Cancel while running                           | `cancel_requested` set; in-process abort (embedded) or `arcwise:cancel` pub/sub (BullMQ); the heartbeat poll is the backstop           |
| Worker receives SIGTERM                        | Stops taking jobs; in-flight jobs aborted with reason `shutdown` and released to `queued` (not counted as blame)                       |
| Worker crashes                                 | Heartbeat stops; recovery loop requeues the job after `JOB_STALE_AFTER_MS`                                                             |
| Redis flushed                                  | No result or state is lost (database is the source of truth); queued jobs are re-enqueued at the next worker start (not verified against a live Redis) |
| Quality-gate run interrupted                   | In embedded mode marked failed at next start; experiments run as a background task in the web process, not on the durable queue        |

The UI shows a cancelled analysis as `failed` with the error "The analysis was cancelled." because the legacy status set
has no `cancelled` (`legacyStatus` in `server/services/legacyMap.ts`); `/api/v1/analyses` returns the real status.

## 7. Server-sent events

`streamProgress` in `server/queue/sse.ts`:

- Subscribes to the progress bus **before** reading the database snapshot, so no event falls into the gap.
- Always sends the snapshot first (even with `Last-Event-ID`), then only events whose `seq` is greater than anything already sent.
- Sends `: heartbeat` comments every 15 s and re-reads the job on each tick (heals lost pub/sub messages, drives `event: stale`).
- Ends the stream with `event: done` when the job is terminal, or `event: reconnect` after 10 minutes.
- Falls back to polling the database every 2 s if the bus subscription fails.
- Headers: `Content-Type: text/event-stream`, `X-Accel-Buffering: no`; first line `retry: 3000` (5000 for an already finished analysis).
- At most 5 concurrent streams per user, per process (`sseConnectionCap`).

`/api/v1/analyses/:id/events` sends the named frames as they are. `/api/analyses/:id/events` rewrites `progress` frames into
unnamed `data:` frames in the legacy "Live" shape the current UI listens for. Details in `docs/API_REFERENCE.md`.

## 8. Quality gate (evaluation) flow

```mermaid
flowchart TD
  A["POST .../recommendations/:rid/estimate"] --> B["Show cost to user"]
  B --> C["POST .../validate with confirmedCostUsd and inputs or synthetic"]
  C --> D{"Replayable and key available?"}
  D -- no --> E["400 / 422"]
  D -- yes --> F["Experiment row created, recommendation status testing"]
  F --> G["runEvaluation: baseline and candidate on each input, temperature pinned, retries"]
  G --> H["Scores per input (metric chosen by task)"]
  H --> I["evaluateNonInferiority"]
  I --> J{"Upper bound below -delta?"}
  J -- yes --> K["failed"]
  J -- no --> L{"Failure rate over 5% or n below minN?"}
  L -- yes --> M["inconclusive"]
  L -- no --> N{"Lower bound above -delta?"}
  N -- yes --> O["validated"]
  N -- no --> M
```

Runs happen as a background task in the web process (`server/services/evaluation.ts`), not on the job queue. This is a
known limitation recorded in `docs/IMPLEMENTATION_PROGRESS.md`. The statistics are in `docs/EVALUATION_METHODOLOGY.md`.

## 9. Graceful shutdown

`onShutdownSignals` (`server/runtime.ts`) handles SIGTERM and SIGINT once. The web process closes the HTTP server (idle
connections immediately, the rest after 5 s, because SSE holds connections open), then `runtime.shutdown()`: recovery loop,
queue (`close` waits for in-flight jobs, then aborts them with `shutdown`), evaluation drain (up to 10 s), bus, Redis, database,
temporary clone directories. The forced-exit deadline is 30 s for the web process and `JOB_TIMEOUT_MIN` minutes + 30 s for
the worker. Shutdown logging under `tsx watch` on Windows was not verified.

## 10. Known architectural limitations

- Production-shaped mode has never run against real Postgres or Redis.
- Quality-gate experiments are not durable across processes; replay progress is held per process.
- GitHub OAuth tokens are kept in process memory only (`GithubTokenCache`); after a restart repo listing falls back to the public API.
- The pipeline parses each repository twice (`buildStructure` and `analyzeFiles`).
- The legacy SSE stream ends at completion and the UI reconnects about every 5 s to pick up replay progress.
- Rate limits other than the Redis-backed ones, the login throttle and the SSE cap are per process.
- The server runs TypeScript through `tsx` in production; there is no compiled server build (audit R-9).
