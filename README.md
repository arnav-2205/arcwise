# Arcwise

**See how a codebase works, where it is risky, and what its AI calls cost, with every number labelled by how much evidence stands behind it.**

Arcwise reads a public GitHub repository (or one of the bundled sample projects) without running it and produces:

- a **dependency map** of the files, built from real syntax trees (TypeScript compiler API for TS/JS, tree-sitter for Python), with import cycles marked;
- **risk findings** from 18 deterministic rules (secrets, SQL built from strings, command injection, SSRF, weak authentication, unchecked LLM output and more), each tied to a file and line range and labelled _confirmed_ or _potential_;
- an inventory of **LLM call sites** (OpenAI, Anthropic, Google, AI SDK, LangChain, LiteLLM and HTTP calls to known hosts) with an **estimated** monthly cost from a dated price registry, and cost-saving **recommendations**;
- an optional **quality gate** that replays a recommendation (for example a cheaper model) against the current version on the same inputs and reports **validated**, **inconclusive** or **failed** using a non-inferiority test.

![Arcwise homepage](docs/screenshots/home.jpg)

> The screenshots in `docs/screenshots/` come from the earlier version of the UI and are kept for orientation only; labels in the current UI differ (for example "Estimate only" and "Validated" instead of "Proven").

---

## What is verified and what is not

"Verified" here means a command was run and its output recorded (see `docs/IMPLEMENTATION_PROGRESS.md`, `docs/BENCHMARKS.md`, `docs/agent-notes/`). Nothing that needs credentials has been run.

| Area                                                                | Status                                                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit and integration test suite (`npx vitest run`)                  | **Verified**: 55 test files, 1,212 passed, 9 skipped, 0 failed (run while writing these docs)                                                                 |
| Embedded mode (PGlite + in-process queue, one process)              | **Verified** in the integration tests and by driving a real server with curl (`docs/IMPLEMENTATION_PROGRESS.md`, "Integration")                               |
| Database schema and migration                                       | **Verified on PGlite** (19 tables, generated migration applied in every DB test). **Not applied to Neon**; no live Neon tests                                 |
| Production-shaped mode (Postgres + Redis/BullMQ, separate worker)   | **Not verified**: no Postgres server or Redis was available. The BullMQ adapter is tested only with a mocked `bullmq`; 7 live contract tests are skipped      |
| Symlink-traversal fix (audit S-1)                                   | Fix **confirmed by code inspection** and by a git-plumbing test; the 2 real-symlink tests are **skipped on Windows** (EPERM) and are meant to run on Linux CI |
| CI workflow (`.github/workflows/ci.yml`)                            | Written; **never run** (the branch has not been pushed)                                                                                                       |
| Live LLM calls, provider replays, LLM judge                         | **Not verified**: fake model and fake provider only                                                                                                           |
| GitHub OAuth, real `github.com` clone, OSV live lookups             | **Not verified**: tested against fakes and local bare repositories only                                                                                       |
| Analysis performance on synthetic repos (102 / 1,017 / 5,084 files) | **Measured**, one run each, on one machine: see `docs/BENCHMARKS.md`                                                                                          |
| End-to-end and real-repository benchmarks                           | **Pending**; being added in the same release, see `docs/BENCHMARKS.md`                                                                                        |
| Pricing registry                                                    | 40 entries: 30 checked against provider pages on 2026-12-09, **10 unverified** (`npm run pricing:check` exits 1 by design)                                    |

---

## Quickstart

Requires **Node 22+** and **git** (git is used to clone repositories).

### Embedded mode (no configuration)

```bash
npm install
npm run dev
```

With no environment variables, Arcwise runs as **one process**: an embedded PostgreSQL (PGlite, stored in `.data/pglite`), an in-process job queue and an in-process progress bus. Migrations are applied at startup. Open <http://localhost:3000>, create an account and analyse a sample project (`helpdesk`, `fastapi-support`, `nextjs-chat`) or a public GitHub URL.

### Production-shaped mode (Postgres + Redis, two processes)

This mode is implemented but **has not been run against a real Postgres or Redis** (see the table above).

```bash
cp .env.example .env
# set DATABASE_URL (pooled), DIRECT_URL (non-pooled, for migrations), REDIS_URL, ARCWISE_SESSION_SECRET
npm run db:migrate        # applies drizzle/ migrations using DIRECT_URL (falls back to DATABASE_URL)
npm run dev:web           # terminal 1: HTTP + Next.js; enqueues jobs, streams progress
npm run dev:worker        # terminal 2: runs analysis jobs from BullMQ
```

For a production build use `npm run build`, then `npm run start:web` and `npm run start:worker`. `REDIS_URL` without `DATABASE_URL` is rejected at startup (`server/config/env.ts`). `DATABASE_URL` alone gives Postgres with the in-process queue in one process. Full details: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

The repository still contains a `Dockerfile` and `docker-compose.yml` from the earlier single-process version. They are **legacy, unused and untested**, were deliberately left untouched, and are not a supported way to run Arcwise.

---

## Architecture

```mermaid
flowchart LR
  Browser["Browser (Next.js UI)"] -->|"HTTP, cookies"| Web["Web process<br/>server/index.ts<br/>Express + Next.js"]
  Web -->|"SQL"| DB[("PostgreSQL<br/>Neon or PGlite")]
  Web -->|"enqueue / cancel"| Q{{"Queue<br/>BullMQ or in-process"}}
  Q -->|"run job"| Worker["Worker<br/>server/worker.ts<br/>(in-process in embedded mode)"]
  Worker -->|"job state, results"| DB
  Worker -->|"progress events"| Bus{{"Progress bus<br/>Redis pub/sub or in-process"}}
  Bus -->|"SSE"| Web
  Worker -->|"git clone (hardened)"| GH["github.com"]
  Worker -.->|"only with consent + server key"| LLM["Anthropic API"]
```

The database is the source of truth for job state; Redis only carries "run job X" messages and progress events. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Features and where they live

| Feature                                                                                                                  | Code                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Composition root, run modes, graceful shutdown                                                                           | `server/runtime.ts`, `server/index.ts`, `server/worker.ts`                             |
| Analysis pipeline: clone, parse, map, explain, risk, cost, assemble                                                      | `server/engine/pipeline.ts`, `server/services/analysisJob.ts`                          |
| Hardened clone (URL/ref allow-list, minimal git environment, live size and file-count kill, timeout)                     | `server/security/repoUrl.ts`, `server/security/gitFetch.ts`, `server/engine/source.ts` |
| AST parsing, config-aware import resolution, iterative Tarjan cycle detection, capped graph view                         | `server/engine/analysis/`                                                              |
| 18 registry security/reliability rules, stable finding ids, redaction                                                    | `server/security/rules/`, `server/security/engine.ts`, `server/security/redact.ts`     |
| LLM call-site detection (AST for TS/JS, regex for Python), pricing registry, cost model with provenance, recommendations | `server/engine/tokenwise/`                                                             |
| Non-inferiority quality gate, replay with retries, ledger                                                                | `server/engine/gate/`, `server/services/evaluation.ts`                                 |
| Jobs: claim, heartbeat, timeout, retry with backoff, cancel, stale recovery, dead letters                                | `server/queue/`                                                                        |
| Live progress over server-sent events                                                                                    | `server/queue/sse.ts`, `server/routes/api.ts`                                          |
| PostgreSQL schema (19 tables), repositories with ownership in SQL, keyset pagination, legacy JSON importer               | `server/db/`, `drizzle/0000_init.sql`, `scripts/migrate-json-to-db.ts`                 |
| Auth: scrypt passwords, server-side sessions, throttling, GitHub OAuth                                                   | `server/authn/`, `server/routes/auth.ts`                                               |
| HTTP hardening: security headers, same-origin check, rate limits, request ids, one error shape, zod validation           | `server/http/`, `server/routes/index.ts`, `server/api/schemas.ts`                      |
| Health, readiness, Prometheus metrics                                                                                    | `server/routes/ops.ts`                                                                 |
| UI: clustered map (300-node cap), filters, find, findings, honest labels, progress and cancel                            | `components/`, `app/`                                                                  |

---

## The honesty model

Every money figure and every recommendation carries one of these labels (vocabulary from `docs/EVALUATION_METHODOLOGY.md`, UI wording in `components/labels.ts`):

| Label            | Meaning                                                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **estimated**    | Computed from token estimates and an assumed volume (10,000 calls/month unless the user or a usage import says otherwise). Says nothing about quality.                                                    |
| **measured**     | Tokens or volume come from an imported usage file, or per-call cost from a replay.                                                                                                                        |
| **validated**    | The quality gate's one-sided lower bound on the quality difference is above `-delta`, with at least the minimum sample size (183 inputs for a 2-point margin at alpha 0.025) and at most 5% failed calls. |
| **inconclusive** | Not enough evidence either way. Perfect agreement on 100 inputs is inconclusive, not validated (asserted in `tests/integration/app.test.ts`).                                                             |
| **failed**       | The candidate is demonstrably worse than the margin allows.                                                                                                                                               |

A validated monthly saving is always "measured per call x a stated volume"; when the volume is assumed, the label says so. Details: [`docs/EVALUATION_METHODOLOGY.md`](docs/EVALUATION_METHODOLOGY.md).

---

## Security summary

Arcwise treats every repository as hostile input. Controls with their files and tests are in [`docs/SECURITY.md`](docs/SECURITY.md); highlights:

- Repository URLs and branch names are parsed against an allow-list; git runs with a minimal environment (no server secrets), hooks and symlinks disabled, and a live size/file-count watchdog that kills the clone.
- File reads refuse symlinks in any path component and re-check `realpath` containment.
- Nothing is sent to a model unless the server has a key **and** the user ticked consent for that analysis; everything sent is redacted, wrapped in `<repository>` tags and preceded by an "untrusted data" notice.
- Secrets are redacted before source, prompts and call-site text are stored.
- Server-side sessions (only the SHA-256 of the token is stored), scrypt N=2^15 with rehash on login, per-IP and per-account throttling.
- Same-origin check on every state-changing route including `/auth`, strict security headers, no CORS, `trust proxy` 0 by default.
- Provider keys are sealed with AES-256-GCM envelope encryption under `ARCWISE_ENCRYPTION_KEY`.

Known gaps (for example CSP still allows `'unsafe-inline'` scripts, rate limits are per process unless Redis is configured) are listed in `docs/SECURITY.md`.

---

## Commands

| Command                              | What it does                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `npm run dev`                        | Web process with file watching (embedded mode when no env is set)              |
| `npm run dev:web` / `dev:worker`     | Web and worker processes separately (production-shaped mode)                   |
| `npm run build`                      | Next.js production build                                                       |
| `npm run start:web` / `start:worker` | Production web and worker processes (`NODE_ENV=production`, run through `tsx`) |
| `npm test`                           | Vitest, all suites                                                             |
| `npm run test:coverage`              | Vitest with V8 coverage                                                        |
| `npm run typecheck`                  | `tsc --noEmit`                                                                 |
| `npm run lint` / `format:check`      | ESLint / Prettier check                                                        |
| `npm run db:generate`                | Generate a SQL migration from `server/db/schema.ts` (drizzle-kit)              |
| `npm run db:migrate`                 | Apply migrations (DIRECT_URL, then DATABASE_URL, else local PGlite)            |
| `npm run db:migrate:legacy`          | Import the old `.data/*.json` store into the database                          |
| `npm run pricing:check`              | Report stale (over 30 days) and unverified price entries; exits 1 if any       |
| `npm run audit:deps`                 | `npm audit` on production dependencies, high and above                         |

`npm run test:e2e` (Playwright) and `npm run bench` (`scripts/bench/run.ts`) are declared in `package.json`, but at the time of writing their configuration and script are not in this tree; they are being added in the same release. The analysis benchmark that exists today is `npx tsx scripts/bench/generateRepo.ts 1000`.

---

## Documentation

| Document                                                             | Contents                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [`docs/ARCWISE_COMPLETE_GUIDE.md`](docs/ARCWISE_COMPLETE_GUIDE.md)   | Beginner-friendly explanation of everything, with a worked example |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)                       | Components, run modes, request flow, job lifecycle, SSE            |
| [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md)                     | Every route, auth, errors, pagination, SSE                         |
| [`docs/DATABASE_SCHEMA.md`](docs/DATABASE_SCHEMA.md)                 | Tables, indexes, ownership, migrations, Neon notes                 |
| [`docs/SECURITY.md`](docs/SECURITY.md)                               | Threat model, controls, tests, limitations                         |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)                           | Hosting a web and a worker process, env vars, Neon, Redis          |
| [`docs/EVALUATION_METHODOLOGY.md`](docs/EVALUATION_METHODOLOGY.md)   | The statistics of the quality gate                                 |
| [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)                           | Measured numbers and what is still pending                         |
| [`docs/ENGINEERING_AUDIT.md`](docs/ENGINEERING_AUDIT.md)             | The audit that drove this release (finding ids such as S-1, C-1)   |
| [`docs/IMPLEMENTATION_PROGRESS.md`](docs/IMPLEMENTATION_PROGRESS.md) | What was done, verified and left pending                           |
| [`docs/INTERVIEW_PREPARATION.md`](docs/INTERVIEW_PREPARATION.md)     | Pitches and Q&A grounded in the code                               |
| `docs/CASE_STUDIES.md`                                               | Being added in the same release; see the file                      |
| `/api/docs`, `/api/openapi.json`                                     | Generated OpenAPI reference, being added in the same release       |
| [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CHANGELOG.md`](CHANGELOG.md) | How to contribute; what changed                                    |

## Credits

- Builds on ideas and agent prompts from [Understand-Anything](https://github.com/Egonex-AI/Understand-Anything) (MIT). See `NOTICE`.
- The homepage scene and visual theme come from ThreeUI's _Sylva_ landing page (`src/shaders/landing-pages/`, `public/landing-pages/`).
- Three.js (MIT), Lexend typeface (SIL OFL).
