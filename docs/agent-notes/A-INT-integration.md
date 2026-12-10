# A-INT: integration notes

The app now runs end to end on the new modules (server/db, queue, authn, security, http, engine/*). The legacy
`server/store.ts`, `server/jobs.ts`, `server/auth.ts` and `server/routes.ts` are deleted.

## Layout

| File | Role |
| --- | --- |
| `server/runtime.ts` | Composition root: env -> logger -> data layer (+ migrations) -> bus + queue -> services; worker start (re-enqueue queued jobs, recover stale ones, recovery loop); graceful shutdown. |
| `server/index.ts` | Web process: runtime + `buildApp` + Next.js. In embedded mode it also runs jobs. |
| `server/worker.ts` | Worker process (needs DATABASE_URL + REDIS_URL; fails fast otherwise). |
| `server/routes/index.ts` | `buildApp(rt)`: requestId + pino child logger, security headers, no CORS, same-origin check on every state-changing route (incl. /auth), session, routes, standard error shape. |
| `server/routes/api.ts` | JSON API mounted at `/api/v1` and `/api` (one router; shape differences keyed on `req.baseUrl`). |
| `server/routes/auth.ts` | authn router + per-IP limiter + rehash-on-login + `POST /auth/guest` (only with ARCWISE_GUEST=1). |
| `server/routes/ops.ts` | `/health`, `/ready` (DB, Redis when configured), `/metrics` (Prometheus text). |
| `server/services/analysisJob.ts` | The JobProcessor: load source, run pipeline, persist, error classification for retries. |
| `server/services/legacyMap.ts`, `assembler.ts`, `writeBack.ts` | Legacy `Analysis` document <-> relational rows. |
| `server/services/analyses.ts`, `costEdits.ts`, `evaluation.ts`, `github.ts` | API-facing services. |

## Decisions

- **Modes.** No env: PGlite + in-process queue, one process. DATABASE_URL + REDIS_URL: BullMQ + Redis pub/sub,
  separate `start:web` / `start:worker`. DATABASE_URL alone: Postgres + in-process queue (single process).
  Production migrations: `npm run db:migrate`, or ARCWISE_MIGRATE_ON_START=1 (uses DIRECT_URL).
- **Consent.** Nothing goes to a model unless the server has one AND the analysis was created with
  `consentSendToLlm: true` (stored in `analyses.llm_usage`). Default model in the pipeline is NullLlm. Applies to the
  pipeline, prompt rewrites, synthetic inputs and the replay judge.
- **Job errors.** AppError >= 500 -> retryable UPSTREAM_FAILED; AppError 4xx -> non-retryable LIMIT_EXCEEDED /
  SOURCE_REJECTED; TypeError/RangeError/ReferenceError/SyntaxError -> non-retryable PIPELINE_ERROR; others retry.
- **Legacy shapes kept for the UI.** Status `completed -> done`, `cancelled -> failed` ("The analysis was cancelled.").
  `GET /api/analyses` returns an array (+ `X-Next-Cursor`), `/api/v1/analyses` returns `{ items, nextCursor }`.
  `/api/.../events` rewrites streamProgress frames into unnamed `data:` frames in the old Live shape; `/api/v1` sends
  the named frames as they are. The stream ends at a terminal status; the old UI reconnects (retry 5 s) and gets a
  fresh snapshot, which is how replay progress and recommendation status reach it after an analysis has finished.
- **Error shape** is the standard `{ error: { code, message, requestId, details } }`. `lib/client.ts` and
  `components/SignIn.tsx` read `error.message` (also accepting the old string form).
- **Legacy-only fields** live in jsonb: site facts in `pricing_snapshot.sites`, recommendation explanations in
  `recommendations.assumptions`, validation reports in `evaluation_experiments.details.report`. Manifests are stored as
  `source_files` rows with language `manifest`. Public call-site ids are `path#fn` (+`:line` when ambiguous) and do
  not depend on row order. Recommendation ids are DB uuids.
- **Quality gate.** `runEvaluation` + `toLegacyReport`; only `decision === 'validated'` maps to "proven". Runs are a
  background task in the web process (not on the durable queue). In embedded mode a restart marks running
  experiments failed. Replay progress is per process.
- **GitHub tokens** received at sign-in are kept in memory only (the AuthStore has no token column); repo listing
  falls back to the public API by numeric account id.
- **Rehash on login**: after a 200 from `/auth/login`, a hash below the current scrypt cost is replaced.
- **Rate limits**: general per IP on /api, auth per IP on POST /auth/*, analysis create per user, a per-process
  limiter for optimise/validate, SSE connection cap 5 per user (per process).

## Known limitations / follow-ups

- Production-shaped mode (Neon + Redis/BullMQ, two processes) is PENDING: neither service was available here.
- Experiments are not durable across processes; moving them onto the job queue is the next step.
- The pipeline parses twice (buildStructure + analyzeFiles) because parse.ts does not expose its result.
- `components/SignIn.tsx` got a one-line change (outside A-INT ownership) to read the standard error shape.
