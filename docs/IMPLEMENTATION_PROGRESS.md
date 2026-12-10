# Implementation progress

A phase is only marked complete after its acceptance criteria are verified with command output. Anything that needs credentials
(Neon, Redis, LLM keys) is tracked separately as **pending live verification**.

Branch: `upgrade/engineering-v2` (local; nothing pushed).

## Status board

| Phase | Scope | Status |
|---|---|---|
| 1 | Audit and baseline | **Complete** (see `ENGINEERING_AUDIT.md`) |
| 2 | Security fixes | **Complete locally**: S-1 to S-12 implemented and tested. Symlink exploit regression tests are skipped on this Windows host and must pass on Linux CI (not yet run) |
| 3 | PostgreSQL (Neon) and persistence | **Implemented and verified on PGlite.** Schema validated, migration generated, migration applied on PGlite in tests. **Applied to Neon: NOT DONE. Live Neon integration tests: NOT DONE** (no connection string) |
| 4 | Background workers (Redis + BullMQ) | **Implemented and verified with the in-memory queue.** BullMQ contract tests (7) exist but are SKIPPED without a Redis. **Live BullMQ run: NOT DONE** |
| 5 | Source analysis (AST) | **Complete locally** (TS/JS via the compiler API, Python via tree-sitter, resolver, cycles, graph view) |
| 6 | Security rules, LLM cost, optimisation | **Complete locally.** 10 of 40 prices unverified; no precision/recall measured for rules (see `CASE_STUDIES.md` for observed false positives) |
| 7 | Statistical evaluation | **Complete locally** (no live provider or judge calls made) |
| 8 | API, frontend, observability | **Complete locally** (OpenAPI/Swagger, UI upgrades, health/ready/metrics). Cluster/cycle drawing seen in unit tests only, not on screen |
| 9 | Tests and benchmarks | **Complete locally** (see Final verification) |
| 10 | CI/CD and deployment preparation (no Docker) | **Workflow written and parses; NEVER RUN on GitHub** |
| 11 | Documentation | **Complete** (claims cross-checked against the repo; Mermaid not rendered) |
| 12 | Final verification | See the Final verification section below |

## Phase 1: Audit and baseline (complete)

**Done**
- Read the full source; verified suspicions by execution. 40 findings recorded with evidence.
- Baseline: 50 tests pass, `tsc` clean, no lint config, no CI, no coverage tooling.
- Demonstrated the quality-gate flaw numerically (n=50 perfect agreement passes; exact upper bound 7.11 points).

**Shared foundation built by the lead (this branch)**
- Tooling: Prettier + ESLint (flat config) added; whole codebase formatted in one commit; coverage config; npm scripts for every workstream.
- Dependencies installed centrally (avoids concurrent `npm install` corruption): drizzle-orm, drizzle-kit, pg, @electric-sql/pglite, bullmq, ioredis, typescript (now a runtime dependency for the AST parser), web-tree-sitter (pinned to 0.25.10: versions 0.26 and 0.27 are ABI-incompatible with the prebuilt grammars; verified), tree-sitter-wasms, helmet, express-rate-limit, rate-limit-redis, pino, swagger-ui-express, @asteasolutions/zod-to-openapi, supertest, @playwright/test, @vitest/coverage-v8 (pinned 3.2.7 to match vitest 3.2.7).
- Contracts in `server/contracts/` (analysis, jobs, evaluation, auth) and extended legacy types in `lib/types.ts` (backward compatible).
- `server/config/env.ts` (validated configuration), `server/http/errors.ts`, `requestId.ts`, `logger.ts` (redacting).
- Removed dead code: `components/Graph3D.tsx`, dependencies `three` and `@types/three`.

**Tests run:** `npx vitest run` → 65 passed (50 existing + 15 new foundation tests). `npx tsc --noEmit` → clean.
**Lint:** 6 problems remain, all in files owned by later workstreams (`source.ts`, `replay.ts`, `detect.ts`).

**Architectural decisions**
- ORM: **Drizzle** over Prisma. SQL-first migrations are readable and explainable; no code-generation step; works with `tsx`; the same schema runs on `pg` (Neon) and on PGlite (tests and zero-config local development).
- Neon: runtime uses the **pooled** URL (`DATABASE_URL`); migrations use `DIRECT_URL` (non-pooled), because PgBouncer transaction mode breaks session features such as advisory locks.
- Redis is for **transport only** (BullMQ and progress pub/sub); the database is the source of truth for job state, so a Redis flush cannot lose results.
- Two run modes: *embedded* (no env: PGlite + in-process queue, single process) and *production-shaped* (`DATABASE_URL` + `REDIS_URL`: separate web and worker processes). `REDIS_URL` without `DATABASE_URL` is rejected at startup.

**Blockers:** none for implementation. Live verification pending: Neon, Redis, LLM providers, GitHub OAuth.

_Later phases are appended below as they are completed._

## Multi-agent coordination (actual, as run)

Native subagents with isolated git worktrees were available and used. The lead (this session) owns contracts, config, `pipeline.ts`,
`routes.ts` and integration. Wave 1 launched 2026-12-09, seven engineers in parallel, each on its own branch and worktree, with
strictly disjoint file ownership. The two largest roles were split in two because their files do not overlap.

| ID | Role | Owns (summary) |
|---|---|---|
| A2-database | PostgreSQL / Neon persistence | `server/db/**`, `drizzle/**`, legacy importer, `tests/db/**` |
| A3-queue | Redis + BullMQ, workers, SSE | `server/queue/**`, `tests/queue/**` |
| A4-analysis | AST parsing, resolver, graph, cycles | `server/engine/analysis/**`, `server/engine/parse.ts`, `tests/analysis/**` |
| A5a-security-rules | Detection rules, redaction | `server/security/{rules,engine,redact,ast}`, `server/engine/risk/**` |
| A5b-hardening | Repo URL / git / symlinks, auth, HTTP hardening | `server/security/{repoUrl,gitFetch,paths}`, `server/engine/source.ts`, `server/authn/**`, `server/http/{securityHeaders,rateLimit,csrf}.ts` |
| A6a-cost | LLM detection, pricing registry, recommendations | `server/engine/tokenwise/**`, `lib/savings.ts`, `server/cost.ts` |
| A6b-evaluation | Non-inferiority statistics, replay, ledger | `server/engine/gate/**`, `docs/EVALUATION_METHODOLOGY.md` |

Wave 2 (after the lead has merged and reviewed wave 1): frontend + API + OpenAPI, tests / CI / benchmarks, documentation.

Status of wave 1: **all seven workstreams merged and verified by the lead** (2026-12-09). Verification after the last merge, run on the
merged branch: `npx tsc --noEmit` shows exactly 2 errors (a known `req.user` type clash between the new `server/authn` and the legacy
`server/auth.ts`, resolved when the legacy file is deleted during integration); `npx eslint .` clean; `npx prettier --check .` clean;
`npx vitest run`: **52 files, 1,146 passed, 9 skipped, 0 failed** (7 skipped = BullMQ contract tests that need a live Redis, 2 = symlink
tests that need Linux). Per-workstream results and limits are in `docs/agent-notes/` and `docs/INTEGRATION_NOTES.md`.

| Workstream | Merged | Own tests | Not verified |
| --- | --- | --- | --- |
| A3 queue (BullMQ + in-memory) | yes | `tests/queue` | live Redis |
| A6b evaluation (non-inferiority gate) | yes | 79 | real provider/judge calls |
| A5b hardening + auth | yes | 302 (+2 skipped) | real github.com clone, symlink PoC (Linux CI) |
| A2 database (Drizzle, PGlite, Neon-ready) | yes | 57 | Neon migrations executed, live Neon tests |
| A4 AST analysis + graph | yes | 142 | real-world repos |
| A6a cost + pricing | yes | 187 | 10 prices unverified, last 15k chars of Google page unread |
| A5a security rules + redaction | yes | 208 | false-positive rate (no labelled ground truth) |

Still to do (lead): integration (runtime composition root, worker, routes, pipeline to DB, auth swap), then wave 2.
Nothing is wired end to end yet: the new modules exist and are unit-tested, but the running app still uses the legacy path.

**Incident (2026-12-09, wave 1 launch):** the harness created every agent worktree from the original commit `38079b9`, not from the
foundation commit on `upgrade/engineering-v2`, so the agents initially could not see the contracts, config, audit or lint setup their
briefs referenced. Detected by listing the worktrees (`git worktree list`) right after launch; each agent was told to
`git merge upgrade/engineering-v2` and re-check anything built from assumptions. Any agent that reports building against missing
contracts will have its work re-verified during integration.

## Integration (merged 2026-12-10, verified by the lead)

The running app is now wired onto the new modules: embedded mode (no env) uses PGlite + the in-process queue in one process; production mode uses
`DATABASE_URL` + `REDIS_URL` with separate web and worker processes. Legacy `server/store.ts`, `jobs.ts`, `auth.ts` and `routes.ts` are deleted.

Verified by the lead after merging (own commands, not the agent's report):

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | clean (the 2 known auth errors are gone) |
| `npx eslint .` / `npx prettier --check .` | clean |
| `npx vitest run` | 53 files, 1,171 passed, 9 skipped, 0 failed (23 are new end-to-end API tests in `tests/integration`) |
| Real server, embedded mode, driven with curl | `/health` ok; `/ready` database ok, redis "not-configured"; signup works; unauthenticated `/api/analyses` 401; cross-site POST 403 with the standard error body; helpdesk fixture analysis completed (19 files, 18 modules, 25 links, 15 findings, 6 call sites, 11 recommendations, all recommendations `unvalidated`); a second user got 404 for the first user's analysis; `/metrics` served |

Still PENDING / not verified: production-shaped mode (Neon + Redis/BullMQ, worker process), live LLM calls, GitHub OAuth, real github.com clone,
graceful-shutdown logging on Windows `tsx watch`. Known limitations: quality-gate experiments run as a background task in the web process (not on the
durable queue); GitHub OAuth tokens are held in memory only; the pipeline parses each repository twice; the legacy SSE stream ends at completion and the
UI reconnects about every 5 s. Details: `docs/agent-notes/A-INT-integration.md`.

## Final verification (2026-12-10, merged branch `upgrade/engineering-v2`, Windows 11, Node 22.18)

Commands were run on the merged tree by the lead; numbers are copied from their output.

| Command | Result |
| --- | --- |
| `npx vitest run` | 60 files, **1,263 passed, 9 skipped, 0 failed** (7 skipped need a live Redis, 2 need Linux symlinks) |
| `npx vitest run --coverage` (run before the last 5 tests were added) | 59 files, 1,258 passed, 9 skipped. Lines **92.38%** (15,897/17,208), branches **84.96%** (6,015/7,079), functions **92.76%** (885/954), over `server/**` and `lib/**`. Per-directory table: `docs/agent-notes/A8-qa.md` |
| `npx tsc --noEmit` | clean |
| `npx eslint .` | clean |
| `npx prettier --check .` | clean |
| `npm run build` (Next production build) | succeeds (run after the frontend merge) |
| `npm run test:e2e` (Playwright, production build, real server) | 6 passed in 1.2 min |
| Real server in embedded mode driven with curl | see "Integration" above |
| `.github/workflows/ci.yml` | parses as YAML; **never run on GitHub** |

Benchmarks: `docs/BENCHMARKS.md` (analysis engine at three sizes, end-to-end on express, fastapi, django and angular, API latency). Case studies on
five public AI repositories: `docs/CASE_STUDIES.md`, all figures labelled estimated.

### Known limitations that remain

- `GET /api/analyses/:id` rebuilds the whole document per request (over 1 s from about 3,000 files).
- Quality-gate experiments run as a background task in the web process, not on the durable queue.
- GitHub OAuth tokens are held in memory only (sign-in works; token is not persisted).
- The legacy API reports cancelled analyses as failed with a "cancelled" message.
- Rules have no measured precision or recall; the case studies list false positives and misses seen by reading the code.
- Python call-site detection is regex-based; the OpenAI Assistants API is not detected.
- Two routes keep local copies of a few request schemas.
- Default currency setting is INR at a dated 83.5 rate (user-editable).

### PENDING (needs something this environment does not have)

- Migrations applied to Neon and live Neon integration tests (no connection string; none was created).
- BullMQ and the separate worker process against a real Redis; the 7 contract tests are skipped without `TEST_REDIS_URL`.
- Any call to a real model provider (summaries, AI review, optimiser, replays, judge).
- GitHub OAuth, cloning from github.com inside the pipeline, the OSV live path.
- The symlink exploit regression test on Linux, and the CI workflow on GitHub.
- 10 prices still `unverified`.
- Rendering of the Mermaid diagrams, Swagger UI under the CSP, graph clustering and cycle drawing on screen with thousands of nodes.

### Dependency audit exceptions (2026-12-10, from the first GitHub CI run)

The first CI run on GitHub failed the dependency audit. Next.js 15.5.4 had critical advisories; `npm audit fix` moved it to 15.5.29, which cleared them
(build and full suite re-run green). Three high advisories remain and need major upgrades: `zod` (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized
constrained collections; fix is zod 4) and the `postcss` bundled with Next 15 (build-time only; fix needs Next 16). `npm run audit:deps` now runs
`scripts/audit-check.mjs`, which fails on any other high or critical production advisory and on any exception past its review date (2027-03-10). The exceptions
and their reasons are in `audit-allowlist.json`. The zod risk is real and only partly mitigated (HTTP body size limits; schemas not audited for unbounded arrays).
The secret scan's only findings were a fake example password in `docs/API_REFERENCE.md`; `.gitleaks.toml` allow-lists that exact string.
