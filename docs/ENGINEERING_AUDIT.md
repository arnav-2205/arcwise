# Arcwise engineering audit

Audit date: 2026-12-09. Baseline: commit `38079b9` (the version published at github.com/arnav-2205/arcwise).
Method: read the source, then verify each suspicion by running code or commands. The README was **not** treated as evidence.

**Baseline measurements (run before any change):**

| Check | Result |
|---|---|
| `npx vitest run` | 50 tests passed, 2 files (`tests/units.test.ts`, `tests/fixtures.test.ts`) |
| `npx tsc --noEmit` | clean |
| `eslint` | no config existed (added during this upgrade; first run found 11 problems, 5 fixed, 6 assigned to owners) |
| CI | none (`.github/` does not exist) |
| Test coverage tooling | none |
| Live verification of LLM, GitHub OAuth, OSV, provider replays | never run (no credentials; see section 4) |

Severity scale: **Critical** = wrong result presented as true, or exploitable by an outsider. **High** = serious defect or risk. **Medium** = real weakness with limited blast radius. **Low** = hygiene.

---

## 1. Findings

### Correctness and honesty (things Arcwise tells the user that are not fully supported)

| ID | Sev | Finding | Evidence | Fix | Phase |
|---|---|---|---|---|---|
| C-1 | **Critical** | **The quality gate "proves" savings on too little evidence.** A paired bootstrap of identical samples has zero variance, so the confidence interval collapses to `[0, 0]` and the gate passes. With 50 inputs and 0 disagreements the true disagreement rate could still be as high as 7.11 points (exact 97.5% upper bound), against a 2-point margin. | `server/engine/gate/stats.ts` `bootstrapMeanCI` + `gateDecision`. Measured: n=50 → CI `[0,0]`, gate passes, exact bound 7.11; n=100 → 3.62; n=200 → 1.83; n=500 → 0.74. | Replace with a non-inferiority test: exact binomial bound for binary outcomes, bootstrap only for continuous scores, a minimum-n check, and a third outcome ("inconclusive"). Documented in `docs/EVALUATION_METHODOLOGY.md`. | 7 |
| C-2 | High | "Verified monthly saving" mixes a measured per-call saving with an **assumed** volume (10,000 calls/month by default). The ledger and report call it "verified". | `replay.ts` `monthlySaving = (baseCost - candCost) * site.callsPerMonth`; `detect.ts` `DEFAULT_CALLS_PER_MONTH = 10_000`. | Store per-call saving (measured) and volume assumption separately; label the monthly figure "at N calls/month (assumed|from usage)". | 7, 8 |
| C-3 | High | **Pricing data is stale and was not fetched from the provider.** 22 entries, all `checked: 2025-10-01` (14 months old today). Values were entered from model knowledge, and the `source` URLs were never fetched, yet the UI shows "list prices as of <date>". | `server/engine/tokenwise/pricing.json`. `pricing:check` would flag every row. | Registry schema with `currency`, `effectiveDate`, `verification` status; attempt to fetch official pages; entries that cannot be verified are labelled unverified in UI. | 6 |
| C-4 | High | Replays do not pin `temperature`, so both versions sample at the provider default. That adds noise that can hide or fake a regression; there are no repeated trials. | `replay.ts` `httpCaller` request bodies contain no `temperature`. | Pin temperature 0 (or documented value), record it, support repeats. | 7 |
| C-5 | Medium | Without labels, "classification" quality is *agreement with the baseline*, so any difference counts as a loss even if the candidate is right. Scores are therefore never positive. | `scoring.ts` `classificationDiff`. | Report as "agreement", not "quality"; use labels when given; document the limitation. | 7 |
| C-6 | Medium | LLM-backed behaviour fails **silently**: `llmReview` returns `[]` and `llmExplain` leaves structural summaries when the model errors, with no warning. `completeJson` swallows both attempts. | `risk/review.ts`, `explain.ts`, `llm.ts` `completeJson`. | Surface per-stage warnings and counts ("12 of 40 files could not be explained"). | 6, 8 |
| C-7 | Low | An analysis whose risk or cost stage failed still ends with status `done` ("Ready"). | `pipeline.ts` `Promise.allSettled` then `a.status = 'done'`. | Add a "completed with warnings" state or show stage failures prominently. | 8 |
| C-8 | Medium | **All LLM-backed code paths have zero tests and have never been executed**: summaries, flows, AI review, optimiser rewrite, synthetic inputs, judge, and both provider HTTP callers. `grep` over `tests/` finds no reference. | `tests/` | Fake `Llm`/provider in the default suite; optional live tests behind env vars. | 9 |
| C-9 | Low | Homepage claims ("line-exact", "proven") are static marketing copy; the `HeroGraph` demo graph is illustrative (it is labelled). | `public/landing-pages/arcwise-home.html`, `components/HeroGraph.tsx` | Keep wording conditional ("proven only after a quality check"); label demo data. | 8 |

### Security

| ID | Sev | Finding | Evidence | Fix | Phase |
|---|---|---|---|---|---|
| S-1 | **High** | **Symlink traversal in the prompt-file reader.** `readText` rejects `..` but then calls `stat` and `readFile`, which follow symlinks. A repository can commit `prompts/support.md -> /etc/passwd`; the content would be read, treated as a system prompt, shown in the UI and possibly sent to an LLM. The file *walker* skips symlinks; this second reader does not. **Confirmed by code inspection.** A proof of concept could not be run on this Windows host (`EPERM` creating symlinks); a regression test is required that runs on Linux CI. | `server/engine/source.ts` `readText` | `lstat` every path component, refuse symlinks, and verify `realpath` stays inside the clone root. | 2 |
| S-2 | **High** | Repository size and file-count limits are enforced **after** the full clone, so a hostile or huge repository consumes disk and bandwidth first. The clone timeout is hard-coded to 180 s. | `source.ts` `loadGithub` (clone) then `walk` (limits) | Enforce size during the clone (watch the directory, kill on breach), configurable timeout. | 2 |
| S-3 | High | `trust proxy` is `1` unconditionally. With no proxy in front, a client can send `X-Forwarded-For: <anything>` and `req.ip` becomes that value, bypassing every IP rate limit and corrupting audit data. | `server/index.ts` `server.set('trust proxy', 1)` | Configurable hop count, default 0. (Added as `TRUST_PROXY` in `server/config/env.ts`.) | 2 |
| S-4 | High | **Sessions cannot be revoked.** A session is a signed cookie with a 30-day expiry and no server-side record; "sign out" only clears the browser's copy, and a stolen cookie works until it expires. | `server/auth.ts` `signValue`, `/logout` | Server-side sessions (random token, only its sha256 stored). | 3 |
| S-5 | Medium | `/auth/*` routes are mounted outside the same-origin check, so login, signup and logout accept cross-site form posts (login CSRF). | `server/index.ts` mounts `/auth` without `sameOrigin`; it is applied only inside `apiRouter`. | Apply origin/CSRF protection to every state-changing route. | 2 |
| S-6 | Medium | Raw call arguments and system-prompt text are stored unredacted in the analysis document and shown in the UI. A prompt or request that contains a key would be persisted and displayed. Source snapshots *are* redacted; these are not. | `lib/types.ts` `CallSite.argsText`, `PromptInfo.text`; `pipeline.ts` | Redact before persistence and display; drop `argsText` after analysis. | 2, 6 |
| S-7 | Medium | Only `X-Content-Type-Options` and `Referrer-Policy` headers are set: no CSP, `frame-ancestors`, HSTS, or `Permissions-Policy`. | `server/index.ts` | `helmet` with a CSP that fits Next.js and the same-origin world iframe. | 2 |
| S-8 | Medium | Unexpected errors return `e.message` with status 400, leaking internals and mislabelling server faults as client errors. | `server/routes.ts` `wrap` | Central error model (added: `server/http/errors.ts`). | 2 |
| S-9 | Medium | Request bodies are cast (`req.body as {...}`) and checked by hand; there is no schema validation layer. | `server/routes.ts` throughout | zod schemas per route, shared with OpenAPI. | 8 |
| S-10 | Low | Rate-limit and login-attempt maps never evict, so they grow without bound; limits are per process only. | `routes.ts` `hits`, `auth.ts` `attempts` | `express-rate-limit` with an optional Redis store. | 2 |
| S-11 | Low | Password hashing uses scrypt N=16384; current OWASP guidance is stronger (N=2^17, or N=2^15 with p=3). | `auth.ts` `hashPassword` | Raise cost, store parameters in the hash so it can be upgraded. | 2 |
| S-12 | Low | Branch names matching `^[A-Za-z0-9._/-]+$` may start with `-`. It is neutralised by `--branch <value>` and `--`, but should be rejected outright. | `source.ts` `loadGithub` | Strict ref validation. | 2 |
| S-13 | Info | No private-repository support, so there is no consent flow for sending private code to an LLM. Public code is sent to the configured provider with no per-analysis consent record. | `explain.ts` | Consent flag stored with the analysis before any LLM call. | 6 |

### Reliability and architecture

| ID | Sev | Finding | Evidence | Fix | Phase |
|---|---|---|---|---|---|
| R-1 | High | **Job queue is in-memory.** A restart loses queued jobs and marks running ones failed. No retries, backoff, cancellation or timeout. The analysis blocks one of the HTTP process's own slots. | `server/jobs.ts`; `store.ts` `init` | Redis + BullMQ with a separate worker process; database is the source of truth for job state. | 4 |
| R-2 | High | **Progress events are in-process.** SSE uses a module-level `EventEmitter` and a module-level `replayProgress` map, so a separate worker process could not report progress. | `jobs.ts` `bus`; `routes.ts` `replayProgress` | Redis pub/sub progress bus with snapshot-on-connect. | 4 |
| R-3 | High | **Persistence is JSON files plus an in-memory cache.** One document holds an entire analysis; every analysis stays in memory forever; two processes would diverge. | `server/store.ts` `cache` | PostgreSQL with normalised tables (Neon). | 3 |
| R-4 | Medium | **Lost-update races.** `users.json`, `settings.json`, `feedback.json`, `keys.json` are read-modify-write with no lock; concurrent signups can drop a user. | `auth.ts` `saveUser`; `store.ts` `writeDoc` | Transactions and unique constraints. | 3 |
| R-5 | Medium | **Disk write failures are swallowed.** `saveAnalysis` ends its write chain with `.catch(() => {})`, so a failed save is silent data loss. | `store.ts` `saveAnalysis` | Surface and log; transactional DB writes. | 3 |
| R-6 | Medium | **No pagination and unbounded responses.** `GET /analyses` returns every analysis; `GET /analyses/:id` returns the whole graph, all findings and all call sites as a single JSON blob. | `routes.ts` | Pagination; split heavy resources; keyset paging. | 3, 8 |
| R-7 | Medium | Business logic lives in the route file (optimiser, usage import, replay orchestration). | `routes.ts` (336 lines) | Service layer; thin controllers. | 8 |
| R-8 | Medium | **Graph rendering does not scale.** The layout is O(n²) per tick on the main thread; every node is drawn. At 5,000 files that is about 12.5 million pair evaluations per tick. | `components/Graph2D.tsx` `tick` | Server-side graph view with clustering and a node cap; progressive loading. | 5, 8 |
| R-9 | Low | The server has no build step (runs TypeScript via `tsx` at runtime), including in production. Acceptable, but documented rather than hidden. | `package.json` `start` | Document; optional `tsc` emit. | 10 |

### Source analysis

| ID | Sev | Finding | Evidence | Fix | Phase |
|---|---|---|---|---|---|
| P-1 | High | **Parsing is regex-based.** String/regex/JSX/template edge cases break function boundaries; no classes or methods for Python; imports misparsed in some forms. | `server/engine/parse.ts` | TypeScript Compiler API for JS/TS; tree-sitter for Python. | 5 |
| P-2 | High | Import resolution understands only relative paths and a hard-coded `@/` → `src/`. No `tsconfig` `paths`/`baseUrl`, no monorepo workspaces, no re-export following, no dynamic imports. | `parse.ts` `resolveImport` | Config-aware resolver with explicit certainty. | 5 |
| P-3 | Medium | No cycle detection. | (absent) | Iterative Tarjan SCC. | 5 |
| P-4 | Medium | LLM-call detection also uses regex and text scanning; loop detection is heuristic. | `tokenwise/detect.ts` `isInLoop` | AST-based detection for TS/JS; keep regex for Python. | 6 |

### Hygiene

| ID | Sev | Finding | Status |
|---|---|---|---|
| H-1 | Low | No ESLint/Prettier configuration. | Fixed (config added, code formatted). |
| H-2 | Low | `components/Graph3D.tsx` (363 lines) was dead code kept only for its type exports; `three`/`@types/three` were unused dependencies. | **Fixed** (types extracted to `components/graphTypes.ts`, file and dependencies removed). |
| H-3 | Low | `components/HeroGraph.tsx` and `components/ThemeSwitch.tsx` are imported nowhere. | Open (frontend phase). |
| H-4 | Low | `src/shaders/landing-pages/LandingPages.tsx` (915 lines) and most of `pageRecipes.ts` are vendored ThreeUI reference files excluded from the build; the homepage HTML exists in three near-identical 200 KB copies. | Open; documented. |
| H-5 | Low | The `Dockerfile` / `docker-compose.yml` from the earlier version were never built or tested, and describe a single-process app. | **Out of scope by instruction; left untouched.** Not part of this upgrade and not claimed. |

---

## 2. What was verified as working

Verified by running it (earlier sessions plus today's baseline): sign-up/login/duplicate/wrong-password flows over HTTP; analysis of the three fixtures with results matching `expected.json`; risk citations always inside the file; secret masking; delete removing the analysis and its source snapshot; the workspace, graph, resizing and dock in a real browser.

## 3. Priorities

1. **P0, wrong or unsafe results:** C-1, S-1, S-2, S-3.
2. **P1, trust and data integrity:** C-2, C-3, C-4, S-4, S-5, S-6, R-1, R-2, R-3.
3. **P2, scale and quality:** P-1, P-2, R-6, R-8, C-6, C-8.
4. **P3, hygiene and polish.**

## 4. What cannot be verified in this environment

| Capability | Why not | What exists instead |
|---|---|---|
| Neon PostgreSQL | No connection string yet | Real Postgres semantics through PGlite (WASM) in tests; migrations generated and applied to PGlite |
| Redis / BullMQ live | No Redis installed or provided | Queue contract tests against an in-memory implementation; BullMQ adapter code with the same contract suite, **pending live run** |
| LLM calls (Claude, OpenAI, Anthropic) | No credentials | Fake providers in the default suite; live tests gated on env vars |
| GitHub OAuth | No OAuth app configured | Code reviewed; **unverified** |
| Symlink exploit PoC | Windows host cannot create symlinks (`EPERM`) | Linux CI runs the regression test |
| OSV live query | Fixtures have no lockfiles | Unit-tested with a fake `fetch`; **live path unexercised** |

This document is updated as findings are fixed. See `docs/IMPLEMENTATION_PROGRESS.md`.

## Resolution status (2026-12-10)

Written after the upgrade, from the code and test runs on the merged branch. "Fixed" means the code change exists and a test exercises it.
Nothing here was verified against Neon, a live Redis, a real model provider or GitHub Actions; those are called out as PENDING.

| ID | Status | What changed / what remains |
| --- | --- | --- |
| C-1 | **Fixed** | Non-inferiority gate (`server/engine/gate`): n=50 with perfect agreement is `inconclusive` (minimum 183 for a 2-point margin); only `validated` is shown as proven. Tests: `tests/evaluation`, integration test with 100 perfect agreements. |
| C-2 | **Mitigated** | Saving is measured per call and multiplied by an assumed volume; the volume and its source are stored and shown, and the UI never calls an assumed-volume figure verified. The volume is still an assumption unless the user imports usage. |
| C-3 | **Partly fixed** | Zod-validated registry; 30 of 40 entries were read from provider pages on 2026-12-09, 10 remain `unverified` and are flagged (`npm run pricing:check` exits 1 until they are checked). Unknown models have no price. The last 15k characters of the Google pricing page were not read. |
| C-4 | **Fixed** | Temperature pinned to 0 and recorded; repeats and provider errors recorded. Not run against a real provider. |
| C-5 | **Mitigated** | Unlabelled classification is reported as "agreement with the baseline", never accuracy. |
| C-6 | **Fixed** | Review and explanation failures become warnings (`reviewFiles`, pipeline missing-explanation warning); tests with fake models. |
| C-7 | **Partly fixed** | A failed stage adds a warning and the UI shows a "steps failed, results incomplete" strip, but the analysis status is still `done`. |
| C-8 | **Partly fixed** | Review, explain, optimiser and evaluation paths now run in tests with fake models. None has ever run against a live provider. |
| C-9 | **Fixed** | Homepage copy now says "quality-gated" / "Validated, not promised". "Line-exact" stays: findings are verified against the cited lines. The decorative demo graph was deleted. |
| S-1 | **Fixed in code** | `resolveInside` and `lstat`-only walk. The symlink test is skipped on this Windows host (EPERM); it must pass on Linux CI, which has not run. Exploit not demonstrated here. |
| S-2 | **Fixed** | Supervised clone kills at the size, file-count or time limit. Tested with local repos and a fake git; not against github.com. |
| S-3 | **Fixed** | `TRUST_PROXY` is configurable (default 0). |
| S-4 | **Fixed** | Server-side sessions, hashed tokens, revocation on logout. |
| S-5 | **Fixed** | Same-origin check on every state-changing route including `/auth`. |
| S-6 | **Fixed** | Redaction before persistence and before any model call; raw arguments are not stored. Property-tested over 14 secret formats. |
| S-7 | **Fixed** | helmet CSP, HSTS (production), frame-ancestors, Permissions-Policy. `'unsafe-inline'` remains for scripts (documented); dev allows eval, production never does. |
| S-8 | **Fixed** | Unexpected errors are a generic 500 with a request id; validation errors no longer echo enum values. |
| S-9 | **Fixed** | zod validation on every route. Two routes still hold local copies of a few request schemas (a test guards against drift). |
| S-10 | **Fixed (per process)** | Bounded, expiring limiter state. The login throttle, the expensive-action limiter and the stream cap are per process even with Redis. |
| S-11 | **Fixed** | scrypt N=2^15 with stored parameters; rehash on login. |
| S-12 | **Fixed** | Branch names validated like git ref names; leading `-` rejected. |
| S-13 | **Fixed** | No source is sent to a model unless a server key exists and the analysis was created with explicit consent. |
| R-1 | **Fixed locally** | Durable job state in the database; BullMQ queue implemented with retries, backoff, cancel, timeout and dead letters. In-memory queue exercised; **BullMQ never run against a live Redis**. |
| R-2 | **Fixed locally** | Progress bus (in-process or Redis pub/sub) and SSE with snapshot first. Redis path unverified. |
| R-3 | **Fixed locally** | PostgreSQL schema via Drizzle (19 tables). Verified on PGlite; **not applied to Neon**. |
| R-4 | **Fixed** | Transactions and conditional updates; 20-way claim race passes on PGlite (single connection, so not proof of row locking). |
| R-5 | **Fixed** | Database errors propagate; failed saves fail the job. |
| R-6 | **Partly fixed** | Keyset pagination on lists, files and edges. `GET /api/analyses/:id` still builds the full document per request: 1.06 s p50 at 2,987 files and 1.54 s at 6,701 (measured). |
| R-7 | **Fixed** | Service layer under `server/services`. |
| R-8 | **Fixed in code** | Client-side clustering and server `buildGraphView`. Clustering and cycle drawing verified in unit tests only, not on screen with thousands of nodes. |
| R-9 | **Open (documented)** | The server still runs TypeScript through `tsx` at runtime. |
| P-1 | **Fixed** | TypeScript compiler API and tree-sitter (Python), heuristic fallback marked. |
| P-2 | **Fixed** | tsconfig/jsconfig `paths`, workspaces, extension probing; resolved, heuristic and unresolved are distinguished. Package `imports` (`#alias`) and `references` not interpreted. |
| P-3 | **Fixed** | Iterative Tarjan; planted cycles found on four benchmark seeds. |
| P-4 | **Fixed for TS/JS** | AST-based detection with provider evidence. Python is still regex. Aliased clients and the OpenAI Assistants API are not detected. |
| H-1 | **Fixed** | ESLint and Prettier configured and enforced in CI. |
| H-2 | **Fixed** | Dead 3D component and dependencies removed. |
| H-3 | **Fixed** | `HeroGraph.tsx` and `ThemeSwitch.tsx` deleted. |
| H-4 | **Open** | Vendored reference files under `src/shaders` remain, excluded from the build. |
| H-5 | **Out of scope** | Docker files left untouched by instruction. |
