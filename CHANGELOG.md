# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). No version number has been assigned to this release yet.

## [Unreleased]: engineering upgrade (branch `upgrade/engineering-v2`)

Based on the audit in `docs/ENGINEERING_AUDIT.md` (baseline commit `38079b9`). Progress, verification and pending items:
`docs/IMPLEMENTATION_PROGRESS.md`.

### Added

- PostgreSQL persistence with Drizzle ORM: 19 tables, 24 indexes, generated migration `drizzle/0000_init.sql`, PGlite for
  embedded mode and tests, node-postgres for Neon (pooled `DATABASE_URL`, `DIRECT_URL` for migrations), and a legacy JSON
  importer (`npm run db:migrate:legacy`) (audit R-3, R-4, R-5).
- Background jobs: one lifecycle (`server/queue/runJob.ts`) with atomic claim, heartbeat, timeout, classified retries with
  exponential backoff, cancel, dead letters and stale-job recovery; in-memory and BullMQ backends; Redis pub/sub progress bus;
  separate worker process `server/worker.ts` (audit R-1, R-2).
- Two run modes chosen by environment: embedded (one process) and production-shaped (web + worker).
- Server-sent events with snapshot-first delivery, `Last-Event-ID`, heartbeats and stale detection.
- AST-based analysis: TypeScript compiler API for TS/JS, web-tree-sitter for Python (with a heuristic fallback),
  config-aware import resolution (tsconfig paths, workspaces, Python packages) with explicit certainty, iterative Tarjan cycle
  detection, a capped and clustered graph view (audit P-1, P-2, P-3, R-8).
- Security rule engine with 18 registered rules (`ARC-SEC-001` to `011`, `ARC-LLM-001` to `003`, `ARC-REL-001` to `004`),
  confirmed/potential kinds, CWE and remediation, stable finding ids, and positive/negative fixtures per rule.
- Redaction for storage (`redactSecrets`) and for the LLM (`redactForLlm`, `redactDeep`) (audit S-6).
- Per-analysis consent before any source is sent to a model (audit S-13).
- Pricing registry with verification status and dates (40 entries; 30 checked against provider pages, 10 unverified),
  AST call-site detection for TS/JS, a cost model with provenance, and recommendations with explanations (audit C-2, C-3, P-4).
- Non-inferiority quality gate: exact Clopper-Pearson and Newcombe bounds for binary scores, BCa bootstrap / t / bounded-range
  bounds for continuous scores, minimum sample size, three decisions (validated, inconclusive, failed), pinned temperature,
  repeats, retries, cost ceiling, measured-per-call ledger (audit C-1, C-2, C-4, C-5). Methodology in
  `docs/EVALUATION_METHODOLOGY.md`.
- Server-side sessions, scrypt N=2^15 with rehash on login, per-IP and per-account login throttling, audit events
  (audit S-4, S-11).
- HTTP hardening: helmet security headers with CSP, no CORS, same-origin check on every state-changing route including
  `/auth`, configurable `TRUST_PROXY`, rate limits with an optional Redis store, request ids, a single error model, zod
  validation of every route (audit S-3, S-5, S-7, S-8, S-9, S-10).
- Hardened repository loading: URL and ref allow-lists, minimal git environment, hooks and symlinks disabled, live size and
  file-count watchdog, configurable clone timeout, symlink-refusing path containment (audit S-1, S-2, S-12).
- Operational endpoints `/health`, `/ready`, `/metrics`; graceful shutdown for both processes.
- API v1 mount (`/api/v1`) with cursor pagination, idempotent analysis creation (`Idempotency-Key`), cancel endpoint, paged
  file and edge readers, graph summary.
- Frontend: clustered map with a 300-node cap, filters and file search, cycle and uncertain-edge styling, honest evidence
  labels, finding fields and filters, progress with cancel and retry, accessibility work (audit R-8, C-7, C-9, H-3).
- Tooling: ESLint flat config, Prettier, Vitest coverage, GitHub Actions workflow (format, lint, types, tests, build,
  Linux security regression job, `npm audit`, gitleaks, optional live integration).
- Tests: from 50 tests in 2 files at baseline to 55 files with 1,221 tests (1,212 passed, 9 skipped) on this branch.
- Documentation: architecture, API reference, database schema, security, deployment, evaluation methodology, benchmarks,
  complete guide, interview preparation, contributing guide.

### Changed

- The quality gate no longer passes on a collapsed `[0, 0]` bootstrap interval; small samples are `inconclusive` (audit C-1).
- "Verified"/"Proven" wording replaced by estimated / measured / validated / inconclusive / failed in the API and UI.
- Monthly savings are "measured per call x stated volume", with the volume's source, never "verified" when the volume is assumed.
- Finding ids changed format to `ARC-SEC-001-<12 hex>`; feedback keyed by old ids does not carry over.
- Recommendations now have database UUIDs; call-site ids are `path#function` (plus `:line` when ambiguous).
- `typescript` moved to production dependencies (needed at runtime by the AST parsers).
- Errors now use one body: `{ "error": { "code", "message", "requestId", "details" } }`.

### Removed

- Legacy `server/store.ts` (JSON files), `server/jobs.ts` (in-memory queue), `server/auth.ts` (signed cookies) and
  `server/routes.ts`.
- Dead code `components/Graph3D.tsx`, `components/HeroGraph.tsx`, `components/ThemeSwitch.tsx`, and the `three` dependency.

### Security

- Fixed symlink traversal in the prompt-file reader (S-1), clone limits applied only after the clone (S-2), spoofable client
  IP through `trust proxy` (S-3), unrevocable sessions (S-4), login CSRF (S-5), unredacted call-site and prompt text (S-6).

### Not verified in this release

- Neon (migrations never applied to a real server), Redis/BullMQ live runs, the two-process deployment, GitHub OAuth, real
  github.com clones, OSV, any LLM provider call, the CI workflow (never run), symlink tests on Linux.
- The `Dockerfile` and `docker-compose.yml` are legacy and untouched; they are not part of this release.

## [Baseline]: `38079b9`

Initial public version: Express + Next.js app with JSON-file storage, in-memory job queue, regex parsing, rule-based risk
findings, LLM call-site detection with a static price list, and a bootstrap-based quality gate. 50 tests in 2 files.
