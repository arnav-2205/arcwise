# API reference

Hand-written from the router files: `server/routes/index.ts`, `server/routes/api.ts`, `server/routes/auth.ts`,
`server/routes/ops.ts`, `server/authn/router.ts`, with request schemas from `server/api/schemas.ts`. The examples use
the request and response shapes asserted in `tests/integration/app.test.ts`.

A generated OpenAPI document (`/api/openapi.json`, browsable at `/api/docs`) is being added in the same release by
another engineer; when it exists, it is the machine-readable reference. This file does not describe its contents.

## 1. Conventions

### Base paths

The JSON API is mounted twice, at `/api/v1` and at `/api` (the paths the current UI calls). The two differ only in:

| Route                      | `/api`                                                                                | `/api/v1`                                                               |
| -------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `GET /analyses`            | JSON array of summaries; next cursor in the `X-Next-Cursor` header; default limit 100 | `{ "items": [...], "nextCursor": string or null }`; default limit 25    |
| `GET /analyses/:id/events` | unnamed `data:` frames in the legacy "Live" shape                                     | named `event: progress` frames as produced by `streamProgress`          |
| Analysis status values     | `queued`, `running`, `done`, `failed` (`cancelled` is shown as `failed`)              | `queued`, `running`, `completed`, `failed`, `cancelled` (list endpoint) |

`GET /api/analyses/:id` returns the same document on both mounts (the UI's `Analysis` type from `lib/types.ts`).

### Authentication

- Session cookie set by `POST /auth/signup`, `POST /auth/login`, the GitHub OAuth callback or `POST /auth/guest`.
  Name: `aw_session` in development, `__Host-aw_session` in production (Secure). Always `HttpOnly`, `SameSite=Lax`, `Max-Age` 30 days.
- Server-side session: only `sha256(token)` is stored. Absolute lifetime 30 days, idle timeout 14 days.
- Routes after `requireUser()` answer `401 UNAUTHENTICATED` without a valid session.

### Same-origin requirement (CSRF)

Every `POST`, `PUT`, `PATCH` and `DELETE` (including `/auth/*`) passes `requireSameOrigin` (`server/http/csrf.ts`):

- `Sec-Fetch-Site: cross-site` or `same-site` is refused.
- Otherwise `Origin` (or else `Referer`) must match `Host` or the host of `ARCWISE_BASE_URL`.
- A request with none of these headers passes **only if it carries no session cookie** (a non-browser client without ambient credentials).

Refusal is `403 FORBIDDEN`. Scripted clients that use a session cookie must therefore send `Origin` matching the server,
or `Sec-Fetch-Site: same-origin` (as the tests do). The integration test shows that a cookie-bearing `DELETE` with no origin headers is refused.

### Errors

Every error has the same body (`server/http/errors.ts`):

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "The request is not valid.",
    "requestId": "…",
    "details": [{ "path": "fixture", "message": "…" }]
  }
}
```

| Code                | Status | When                                                                                     |
| ------------------- | ------ | ---------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED` | 400    | zod validation, invalid JSON body, invalid repo URL or branch, bad `Idempotency-Key`     |
| `UNAUTHENTICATED`   | 401    | no or expired session; wrong credentials on login (same message for every login failure) |
| `FORBIDDEN`         | 403    | same-origin check failed; CORS preflight                                                 |
| `NOT_FOUND`         | 404    | unknown route, or a resource that does not exist **or belongs to another user**          |
| `CONFLICT`          | 409    | email already registered; a replay already running for that recommendation               |
| `PAYLOAD_TOO_LARGE` | 413    | body over the limit (10 KB on `/auth`, 25 MB on the API)                                 |
| `UNPROCESSABLE`     | 422    | recommendation cannot be replayed; repository limits (inside a job)                      |
| `RATE_LIMITED`      | 429    | rate limit or login throttle; `Retry-After` header is set                                |
| `UPSTREAM_FAILED`   | 502    | clone timeout or failure, provider failure                                               |
| `INTERNAL`          | 500    | anything unexpected; details are logged with the request id, never returned              |

Every response carries `X-Request-Id`.

### Ownership

Every analysis route looks the analysis up with the caller's user id. Another user's analysis is a `404 NOT_FOUND`, never
a `403`, so existence is not disclosed (integration test: user B gets 404 on eight different reads and writes of user A's analysis).

### Rate limits (`server/http/rateLimit.ts`, wired in `server/routes/`)

| Limiter         | Scope                                                                                  | Default                        | Store                                              |
| --------------- | -------------------------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------- |
| general         | every `/api` request, per IP                                                           | 300 per minute                 | Redis when `REDIS_URL` is set, else process memory |
| auth            | every `POST /auth/*`, per IP                                                           | 20 per 15 minutes              | same                                               |
| analysis create | `POST /analyses`, per user                                                             | 10 per hour                    | same                                               |
| expensive       | `/optimise` and `/validate`, per user                                                  | 20 per 10 minutes              | process memory                                     |
| login throttle  | per IP (20 failures / 15 min) and per account (5 / 15 min), lockout doubling to 15 min | see `server/authn/throttle.ts` | process memory (`MemoryAttemptLimiter`)            |
| SSE connections | concurrent streams per user                                                            | 5                              | process memory                                     |

### Pagination

- **Analyses**: keyset cursor over `(created_at, id)`, opaque base64url string. `limit` 1 to 100.
- **Files and edges**: opaque keyset cursor (path, id). `limit` 1 to 100 (default 25). Response `{ "items": [...], "nextCursor": string or null }`.
- A malformed cursor is a `400`.

## 2. Operational endpoints

Mounted at the root and again under `/api` and `/api/v1` (where they shadow the API router's own `GET /health`).

| Method | Path       | Auth      | Response                                                                                                            |
| ------ | ---------- | --------- | ------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`  | none      | `200 { "status": "ok", "uptimeSec": 12 }` (liveness; no dependencies checked)                                       |
| GET    | `/ready`   | none      | `200 { "status": "ready", "checks": { "database": "ok", "redis": "not-configured" } }`, or `503` with `"not-ready"` |
| GET    | `/metrics` | see below | Prometheus text: `arcwise_jobs{status="…"}` gauges, `process_uptime_seconds`, `arcwise_queue_mode{mode="…"}`        |

`/metrics` is open in development, requires `Authorization: Bearer $ARCWISE_METRICS_TOKEN` when that variable is set, and
returns `404` in production when it is not set.

## 3. Auth routes (`/auth`)

| Method | Path                    | Body / query                                | Success                                                                               |
| ------ | ----------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| POST   | `/auth/signup`          | `{ "email", "password", "name"?, "next"? }` | `200 { "ok": true, "next": "/", "user": {…} }` + session cookie                       |
| POST   | `/auth/login`           | `{ "email", "password", "next"? }`          | `200 { "ok": true, "next": "/", "user": {…} }` + session cookie                       |
| POST   | `/auth/logout`          | none                                        | `200 { "ok": true }` (JSON clients) or `303` to `/`; the session row is deleted       |
| GET    | `/auth/github`          | `?next=/path`                               | `302` to GitHub (or `/?auth=not-configured`)                                          |
| GET    | `/auth/github/callback` | `?code&state` from GitHub                   | `302` to `next`, or `/?auth=failed`                                                   |
| POST   | `/auth/guest`           | `?next=/path`                               | `303` with a session for a new private guest identity; `404` unless `ARCWISE_GUEST=1` |

Rules: password 8 to 128 characters, not in an embedded common-password list, not a single repeated character. Signup
with an existing email is `409` (account existence is disclosed on signup, not on login). Every login failure is the same
`401` and runs a full scrypt. `next` is accepted only as a same-site absolute path. GitHub OAuth has only been tested
against a fake `fetch`.

```bash
curl -i -c jar.txt -H 'Content-Type: application/json' -H 'Origin: http://localhost:3000' \
  -d '{"email":"carol@example.com","password":"a-long-test-passphrase-42","name":"Carol"}' \
  http://localhost:3000/auth/signup
```

## 4. Public API routes (no session required)

| Method | Path                | Response                                                                                                                                                                                       |
| ------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/me`           | `{ "user": { "id", "login", "name", "email", "avatarUrl" } or null, "auth": { "github": bool, "dev": bool } }`. Never includes the password hash.                                              |
| GET    | `/api/config`       | `{ "llm": bool, "llmConsentRequired": true, "canStoreKeys": bool, "settings": {…}, "fixtures": [...], "pricingAsOf", "stalePrices", "pricing": {…}, "github": bool }`                          |
| GET    | `/api/reports/:vid` | Shareable quality-gate report by experiment UUID: `{ "report": {…, "id"}, "repo", "title", "usesShorterPrompt", "callsPerMonth", "pricingAsOf" }`. No source code. Only completed experiments. |

The report link is public to anyone who has the UUID. It reveals the repository label (`owner/name`) and the
recommendation title.

## 5. Signed-in API routes

All paths below are shown under `/api`; the same paths exist under `/api/v1`. `:id` is an analysis UUID, `:rid` a
recommendation UUID.

### Account and catalogue

| Method | Path        | Body / query                                                                                        | Response                                                                                           |
| ------ | ----------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| GET    | `/repos`    |                                                                                                     | The user's GitHub repositories (OAuth token from memory, else public API by account id)            |
| GET    | `/settings` |                                                                                                     | `{ "currency": "INR" or "USD", "fxRate", "fxAsOf", "defaultDelta" }`                               |
| PUT    | `/settings` | any of `currency`, `fxRate` (>0, max 100,000), `fxAsOf` (`YYYY-MM-DD`), `defaultDelta` (>0, max 50) | The saved settings                                                                                 |
| GET    | `/branches` | `?url=https://github.com/owner/repo`                                                                | Branch names (`git ls-remote` through the hardened git runner)                                     |
| GET    | `/pricing`  |                                                                                                     | `pricingReport()` (per-model verification, age, stale flag, warning) + `asOf`, `models`, `example` |

Default settings when none are saved: `INR`, `fxRate` 83.5, `fxAsOf` `2025-10-01`, `defaultDelta` 2
(`server/db/repositories/userData.ts`).

### Analyses

| Method | Path                          | Body / query                                                                                                                                                                                                                       | Response                                                                                                                                   |
| ------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/analyses`                   | `?limit=1..100&cursor=…&status=queued,running,completed,failed,cancelled`                                                                                                                                                          | See base-path table                                                                                                                        |
| POST   | `/analyses`                   | exactly one of `{ "repoUrl", "branch"? }` or `{ "fixture": "helpdesk" or "fastapi-support" or "nextjs-chat" }`, plus `"consentSendToLlm": bool` (default false). Optional header `Idempotency-Key` (8 to 128 of `[A-Za-z0-9._:-]`) | `202 { "id", "created": true }`; a repeated key returns `200 { "id", "created": false }`                                                   |
| GET    | `/analyses/:id`               |                                                                                                                                                                                                                                    | The full `Analysis` document (graph, findings, call sites, recommendations, validations, stages, warnings)                                 |
| DELETE | `/analyses/:id`               |                                                                                                                                                                                                                                    | `{ "deleted": id }`. Permanent: cascades to every child row and the stored source                                                          |
| POST   | `/analyses/:id/cancel`        |                                                                                                                                                                                                                                    | `{ "id", "status", "cancelRequested": true }`                                                                                              |
| GET    | `/analyses/:id/events`        | header `Last-Event-ID` optional                                                                                                                                                                                                    | Server-sent events (section 6)                                                                                                             |
| GET    | `/analyses/:id/source`        | `?path=lib/ticketService.ts`                                                                                                                                                                                                       | `{ "text": "…" }` (redacted copy; 404 if not stored, for example over the size cap)                                                        |
| GET    | `/analyses/:id/files`         | `?limit&cursor&q=substring&layer=interface,service,ai,data,config&inCycle=0,1,true,false`                                                                                                                                          | `{ "items": [...], "nextCursor" }`                                                                                                         |
| GET    | `/analyses/:id/edges`         | `?limit&cursor`                                                                                                                                                                                                                    | `{ "items": [...], "nextCursor" }`                                                                                                         |
| GET    | `/analyses/:id/graph`         |                                                                                                                                                                                                                                    | Aggregates: file count, LOC, files in cycles, files by layer and language, edges by certainty, top 20 external packages                    |
| PATCH  | `/analyses/:id/findings/:fid` | `{ "status": "accepted" or "false_positive" or "fixed" or null }`                                                                                                                                                                  | `{ "feedback": { "<fingerprint>": "false_positive" } }` (feedback is stored per user and repository)                                       |
| PATCH  | `/analyses/:id/callsites`     | `{ "siteId": "lib/ai/classify.ts#classifyTicket", "callsPerMonth": 0..10,000,000,000 }`                                                                                                                                            | The updated `Analysis`; that call site gets `callsSource: "user"`                                                                          |
| POST   | `/analyses/:id/usage`         | `{ "name": "usage.csv", "text": "…" }` (up to 20 MB of text)                                                                                                                                                                       | `{ "analysis", "matched": [models], "unmatched": [models] }`; matched call sites get measured volume and tokens; a malformed file is a 400 |
| POST   | `/analyses/:id/optimise`      | `{ "siteId" }`                                                                                                                                                                                                                     | `{ "result": { "original", "rewrite", "before", "after", "method", "checklist" }, "analysis", "llm", "warning"? }`                         |

Notes:

- `fid` is the finding id from the `Analysis` document (its stored fingerprint, such as `ARC-SEC-001-<12 hex>`).
- Call-site ids are `path#function`, plus `:line` when the same function has several calls.
- `GET /analyses/:id` and `/events` work on both mounts; the `/api/v1/analyses` list adds `status` and `attempts` per item.
- Query parameters `repo` on the list, and the `GraphQuery`/`FindingsQuery` schemas in `server/api/schemas.ts`, are defined but not used by any route yet.

### Quality gate

| Method | Path                                          | Body                                                                                                                                                                                                                    | Response                                                                                            |
| ------ | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| GET    | `/analyses/:id/keys`                          |                                                                                                                                                                                                                         | `{ "openai": bool, "anthropic": bool, "canStore": bool }` (never the key)                           |
| PUT    | `/analyses/:id/keys`                          | `{ "provider": "openai" or "anthropic", "key": "sk-…" or null }`                                                                                                                                                        | Same shape. Saving needs `ARCWISE_ENCRYPTION_KEY` (else 400); `null` deletes. Writes an audit event |
| POST   | `/analyses/:id/recommendations/:rid/estimate` | `{ "n"?: 1..1000, "synthetic"?: bool }`                                                                                                                                                                                 | `{ "n", "costUsd", "provider", "replayable" }` (n is clamped to at least 50)                        |
| POST   | `/analyses/:id/recommendations/:rid/validate` | `{ "confirmedCostUsd", "inputs"?: JSONL with an "input" field per line, "key"?, "synthetic"?, "delta"?, "alpha"? (default 0.025), "repeats"? (1..5), "temperature"? (default 0), "seed"? (default 42), "assertions"? }` | `202 { "started": true, "experimentId" }`                                                           |

Validation rules from `server/services/evaluation.ts`: at least 50 uploaded inputs; synthetic inputs need the server model
**and** the analysis consent; a recommendation that cannot be replayed is `422`; a replay already running is `409`;
`delta` defaults to the user's `defaultDelta`. The run's decision is one of `validated`, `inconclusive`, `failed`
(`docs/EVALUATION_METHODOLOGY.md`). Progress is reported on the analysis event stream; the result appears in
`Analysis.validations` and through `/api/reports/:vid`.

Example from the integration test: 100 inputs with perfect agreement gives `decision: "inconclusive"` (100 is below the
minimum of 183 for a 2-point margin), and the recommendation status becomes `inconclusive`.

## 6. Server-sent events

`GET /api/v1/analyses/:id/events` (named frames):

```text
retry: 3000

id: 7
event: progress
data: {"analysisId":"…","seq":7,"status":"running","stages":[{"key":"parse","label":"Parsing code","status":"done"}],"errorCode":null,"errorMessage":null,"at":"2026-12-10T09:00:00.000Z"}

: heartbeat

event: done
data: {"status":"completed"}
```

Other named events: `stale` (`{ "analysisId", "heartbeatAgeMs" }`, worker heartbeat older than `JOB_STALE_AFTER_MS`) and
`reconnect` (`{ "reason": "max-age" }` after 10 minutes). The stream ends after `done`. Send `Last-Event-ID` to skip
events already seen; the snapshot frame is always sent first.

`GET /api/analyses/:id/events` (legacy, for the current UI) rewrites each `progress` frame into an unnamed frame:

```text
id: 7
data: {"status":"running","stages":[…],"recStatus":[["<recommendation id>","unvalidated"]],"progress":null}
```

`status` uses the legacy values (`done` instead of `completed`; `cancelled` becomes `failed` with
`"error": "The analysis was cancelled."`). `progress` carries quality-gate replay progress when one is running in this
process. The first line is `retry: 5000` for an analysis that has already finished, so the UI reconnects slowly to pick up
replay results.

## 7. End-to-end example (embedded mode)

```bash
BASE=http://localhost:3000
H='Origin: http://localhost:3000'
curl -s -c jar.txt -H 'Content-Type: application/json' -H "$H" \
  -d '{"email":"dev@example.com","password":"a-long-test-passphrase-42"}' $BASE/auth/signup
ID=$(curl -s -b jar.txt -H 'Content-Type: application/json' -H "$H" -H 'Idempotency-Key: demo-key-0001' \
  -d '{"fixture":"helpdesk"}' $BASE/api/analyses | node -pe 'JSON.parse(require("fs").readFileSync(0)).id')
curl -N -b jar.txt $BASE/api/v1/analyses/$ID/events      # until "event: done"
curl -s -b jar.txt $BASE/api/analyses/$ID | head -c 400
curl -s -b jar.txt "$BASE/api/v1/analyses?limit=2"
```

GET requests do not need the `Origin` header. The helpdesk sample produced 18 files on the map, 25 import links,
15 findings, 6 call sites and 11 recommendations (all estimated) when the pipeline was run for these docs (see
`docs/ARCWISE_COMPLETE_GUIDE.md`, section 3).
