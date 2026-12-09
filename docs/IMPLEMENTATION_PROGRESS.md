# Implementation progress

A phase is only marked complete after its acceptance criteria are verified with command output. Anything that needs credentials
(Neon, Redis, LLM keys) is tracked separately as **pending live verification**.

Branch: `upgrade/engineering-v2` (local; nothing pushed).

## Status board

| Phase | Scope | Status |
|---|---|---|
| 1 | Audit and baseline | **Complete** (see `ENGINEERING_AUDIT.md`) |
| 2 | Security fixes | In progress |
| 3 | PostgreSQL (Neon) and persistence | In progress |
| 4 | Background workers (Redis + BullMQ) | In progress |
| 5 | Source analysis (AST) | In progress |
| 6 | Security rules, LLM cost, optimisation | In progress |
| 7 | Statistical evaluation | In progress |
| 8 | API, frontend, observability | Not started |
| 9 | Tests and benchmarks | Not started |
| 10 | CI/CD and deployment preparation (no Docker) | Not started |
| 11 | Documentation | Not started |
| 12 | Final verification | Not started |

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
