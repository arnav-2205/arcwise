# Interview preparation: Arcwise

Everything here is grounded in the code and notes on this branch. File paths point to where the answer can be checked.
Numbers were recomputed while writing this document (commands in the last section). Do not quote anything beyond them.

## 1. Pitches

### 30 seconds

Arcwise reads a GitHub repository without running it and gives three things: a dependency map built from real syntax
trees, risk findings from 18 deterministic rules, and an inventory of every LLM call with an estimated cost and
cheaper alternatives. The interesting part is honesty: a saving is only called "validated" after a statistical
non-inferiority test on replayed inputs; with too little data it says "inconclusive". Under the hood it is an Express and
Next.js app with Postgres, a BullMQ worker and server-sent events, and 1,212 passing tests.

### 1 minute

Add to the 30 seconds: I started with an audit of my own earlier version and found that its quality gate "proved" savings
from 50 identical answers because a bootstrap of zero-variance data collapses to `[0, 0]`. The exact bound at n=50 is
still 7.11 points against a 2-point margin. So I rebuilt the gate as a one-sided non-inferiority test with exact
Clopper-Pearson bounds, a minimum sample size (183 for a 2-point margin) and three outcomes. I also replaced JSON-file
storage with Postgres (19 tables), the in-memory job queue with a database-backed job lifecycle that runs on BullMQ or in
process, regex parsing with the TypeScript compiler API and tree-sitter, and hardened the clone path against hostile
repositories. What I could not verify without credentials (Neon, Redis, live LLMs) is listed as pending, not claimed.

### 3 minutes

1. **Problem.** Teams ship LLM features quickly; they cannot see where the calls are, what they cost, or whether a cheaper model is safe.
2. **What it does.** Clone (hardened) → parse (AST) → map (graph, cycles) → explain (optional model, consent-gated) → risk (rules, OSV) → cost (call-site detection, pricing, recommendations) → assemble. Progress streams over SSE.
3. **Architecture.** Web process (Express + Next.js) and worker process. The database row of an analysis is the job record; Redis is only transport. Embedded mode runs everything in one process on PGlite for zero-config development (`server/runtime.ts`).
4. **Honesty model.** Estimated vs measured vs validated vs inconclusive vs failed, enforced in the API and the UI (`components/labels.ts`).
5. **Security.** A repository is hostile input: URL allow-list, git with a scrubbed environment and hooks/symlinks off, live size watchdog, symlink-refusing reads, redaction before storage and before the LLM, consent gate, server-side sessions, same-origin checks.
6. **Evidence.** 55 test files, 1,212 passed, 9 skipped; integration tests drive the real app over in-memory Postgres; benchmarks on 102 / 1,017 / 5,084-file synthetic repositories.
7. **Limits.** Production mode never run against real Neon/Redis; no live LLM; detection is heuristic with no measured false-positive rate.

### 5 minutes

Use the 3-minute version and add one deep dive. Best choices:

- **The statistics** (section 2.5): why perfect agreement on 50 samples is weak evidence, the `minN` formula, exact vs Newcombe, why "inconclusive" exists.
- **The job lifecycle** (section 2.3): conditional `UPDATE` claims, heartbeats, retry classification, shutdown releases jobs, recovery loop, and why the DB is the source of truth.
- **Hostile repositories** (section 2.4): the symlink bug, how it was found by reading code, how it was fixed, and why the proof of concept is still pending on Linux.

### 10 minutes

Walk through one request end to end with the helpdesk sample (see `docs/ARCWISE_COMPLETE_GUIDE.md`, section 3):
`POST /api/analyses` → zod validation → insert analysis and consent → enqueue → worker claims → pipeline stages → one-transaction
save → SSE `done` → `GET /api/analyses/:id` assembles the document. Then open one recommendation and run the quality gate
mentally: 100 inputs, all agree → `inconclusive` because 100 < 183. Close with what you would do next (section 4).

## 2. Questions and answers

### 2.1 Architecture

1. **Why separate web and worker processes?** Analyses take seconds to minutes of CPU and git I/O. Running them in the HTTP process blocks request handling and dies with deploys. The worker (`server/worker.ts`) scales independently; the web process only enqueues and streams progress.

2. **Why keep an embedded single-process mode?** Zero-config development and tests. With no env, `server/runtime.ts` uses PGlite and `InMemoryQueue`; the same `runJob` lifecycle and repositories run in both modes, so most behaviour is tested without services.

3. **What is the composition root and why have one?** `createRuntime` in `server/runtime.ts` builds env → logger → data layer → migrations → bus + queue → services in one place. Tests pass fakes (`llm`, `callerFactory`, `fetchImpl`) through the same function (`tests/integration/harness.ts`), so the integration tests exercise real wiring.

4. **Why is the database the source of truth instead of Redis?** Redis is volatile and BullMQ state is not designed as a system of record. Every transition is a conditional `UPDATE` on `analyses`; if Redis is flushed, results and states survive and the recovery loop rebuilds transport.

5. **How does progress reach the browser from another process?** The worker publishes `ProgressEvent`s on Redis pub/sub (`RedisProgressBus`); the web process subscribes per analysis and forwards over SSE (`server/queue/sse.ts`). In embedded mode an in-process `LocalProgressBus` does the same.

6. **Why two API mounts (`/api` and `/api/v1`)?** The existing UI expects legacy shapes (array lists, unnamed SSE frames, `done` status). `/api/v1` is the clean contract. One router serves both and branches on `req.baseUrl` (`server/routes/api.ts`), which avoided rewriting the UI during the backend migration.

7. **Why does the UI still receive one big `Analysis` document?** Compatibility. The assembler (`server/services/assembler.ts`) rebuilds it from relational rows. Paged endpoints (`/files`, `/edges`, `/graph`) exist for large repositories, but the UI does not use them yet.

8. **What happens on SIGTERM?** `onShutdownSignals` (`server/runtime.ts`): web closes the server (SSE connections after 5 s), then recovery loop, queue, evaluation drain, bus, Redis, DB, temp dirs. Worker aborts in-flight jobs with reason `shutdown`, which puts them back to `queued` without counting as a failure.

9. **What would break with two web processes?** Per-process state: the login throttle, the expensive-action limiter, the SSE cap and quality-gate replay progress. Replays themselves run in the web process, so they are not durable. Rate limits use Redis when configured.

10. **Why Express and Next.js in one server?** Express owns `/api`, `/auth` and ops routes with middleware order under control; everything else is handed to Next.js (`server/index.ts`). One origin means cookies and the same-origin check are simple.

### 2.2 Database

11. **Why Drizzle instead of Prisma?** SQL-first migrations that are readable, no code-generation step, works with `tsx`, and the same schema runs on node-postgres and PGlite (decision recorded in `docs/IMPLEMENTATION_PROGRESS.md`).

12. **How many tables and why that many?** 19 (`drizzle/0000_init.sql`). The old JSON document was split so files, edges, findings, call sites and experiments can be queried and paged separately, and ownership can be enforced in SQL.

13. **How is ownership enforced?** Every user-owned query filters on `user_id`, directly or via `analyses.user_id`. Inserts that reference a parent use an owner-filtered subquery, so another user's id becomes `NULL` and fails `NOT NULL`, reported as not found (`server/db/repositories/`). The integration test checks eight routes return 404 for another user.

14. **How is a job claimed atomically?** `UPDATE analyses SET status='running', attempts = attempts + 1 ... WHERE id = $1 AND status = 'queued' RETURNING *`. Only one caller can match (`server/db/repositories/jobs.ts`). A 20-way race test passes on PGlite, which proves the logic but not real multi-connection locking.

15. **How does pagination work?** Analyses use a keyset cursor over `(created_at, id)` with a row-value comparison and the index `analyses_user_created_idx`. Application code supplies millisecond timestamps so the cursor round-trips exactly.

16. **Why pooled and direct URLs for Neon?** The app uses the pooled (PgBouncer transaction mode) URL. Migrations need a direct connection because DDL and session features are unsafe through a transaction-mode pooler. The runtime avoids advisory locks, `LISTEN/NOTIFY`, `FOR UPDATE` and named prepared statements.

17. **How are results saved without partial writes?** `saveAnalysisResults` gzips source outside the transaction, then in one transaction updates the analysis, deletes the previous attempt's children and inserts in chunks of at most 20,000 bind parameters (Postgres allows 65,535).

18. **What does the legacy importer do with old "passed" validations?** Imports them as `inconclusive` with the original verdict in `details.legacyPassed`, because the old gate was not a valid test. A flag opts into trusting them (`scripts/migrate-json-to-db.ts`).

19. **What is not stored, on purpose?** Raw call arguments, raw replay inputs (samples are numbers only), provider keys in clear text (sealed blob plus `last4`), session tokens (only SHA-256).

### 2.3 Queue and jobs

20. **Walk through `runJob`.** Claim → heartbeat and cancel-poll timer → timeout timer → processor with an `AbortSignal` → classify the outcome → exactly one terminal transition → publish (`server/queue/runJob.ts`).

21. **How are errors classified for retry?** `classifyError` (`server/queue/errors.ts`): 4xx-like, validation and cancellation are final; network errors, 408/425/429/5xx and timeouts are retryable; unknown errors are retried up to `JOB_MAX_ATTEMPTS`. The processor maps pipeline failures first: limits and bad source are final, programming errors (`TypeError` etc.) are final, upstream 5xx is retryable (`toJobError` in `server/services/analysisJob.ts`).

22. **Why make programming errors non-retryable?** A deterministic bug fails the same way every time; retrying only burns time and possibly LLM budget.

23. **How does cancel work?** The route authorises ownership, then `queue.cancel`: a queued row becomes `cancelled` immediately; a running job gets `cancel_requested` plus an abort (in process) or an `arcwise:cancel` pub/sub message (BullMQ). The heartbeat poll is the backstop. Tested in `tests/integration/app.test.ts`.

24. **What if a worker crashes mid-job?** Its heartbeat stops. The recovery loop (`server/queue/recovery.ts`, every 15 s) requeues jobs whose heartbeat is older than `JOB_STALE_AFTER_MS` (30 s default).

25. **Can a job run twice at once?** Not through claiming. Only if a processor ignores its abort signal past the 10 s grace and a retry starts; processors must honour `ctx.signal`. This is documented, not hidden.

26. **How is a retried job made idempotent?** The save deletes the previous attempt's rows in the same transaction. The integration test fails a job after persisting, lets it retry, and checks row counts equal a clean run.

27. **How is BullMQ configured?** Queue `arcwise-analysis`, `jobId = analysisId` (dedupe), attempts from env, custom backoff equal to the in-memory formula, completed jobs kept 1 h, failed 7 days, dead letters in `arcwise-analysis-dead` (`server/queue/bullmqQueue.ts`). Verified only with a mocked `bullmq`.

28. **How does SSE avoid missing events?** Subscribe first, then read the snapshot, always send the snapshot, then only events with a higher `seq`. A 15 s tick re-reads the job to heal lost messages and detect stale workers (`server/queue/sse.ts`).

### 2.4 Security

29. **What was the symlink bug?** The prompt-file reader rejected `..` but followed symlinks, so a repository could commit `prompts/support.md -> /etc/passwd` and the server would read it and possibly send it to an LLM (audit S-1). Fix: `resolveInside` (`server/security/paths.ts`) `lstat`s every path component and re-checks `realpath`; the clone also sets `core.symlinks=false`.

30. **Was the symlink exploit demonstrated?** No. It was confirmed by code inspection. The Windows machine cannot create symlinks without privilege, so two real-symlink tests skip there and are meant for Linux CI, which has not run yet. A git-plumbing test covers the clone path on Windows.

31. **How do you stop a huge repository from filling the disk?** Limits used to apply after the clone (S-2). Now `runGit` polls the clone directory every 250 ms with `lstat` and kills the process tree on breach, plus a timeout (`server/security/gitFetch.ts`).

32. **What does git see of the server's environment?** Only OS variables (`PATH`, `TEMP` and similar), an empty HOME, no system or global config, `GIT_ALLOW_PROTOCOL=https`. `DATABASE_URL` and API keys are dropped; a test runs a fake git and reads what it received.

33. **How do you handle prompt injection?** Repository content goes inside `<repository>` tags with an "untrusted data" system notice; it is redacted first; output is parsed as JSON and LLM findings must quote real lines. Rules never consult the model. It reduces risk; it is not immunity.

34. **What is the consent gate?** No source is sent to a model unless the server has a key and the analysis was created with `consentSendToLlm: true`, stored before the job can be claimed. An integration test asserts zero model requests without consent.

35. **Why server-side sessions instead of signed cookies?** Signed cookies cannot be revoked (S-4). Now a random token is stored as SHA-256; logout deletes the row; a replayed cookie fails (`tests/security/hardening/session.test.ts`).

36. **How is CSRF handled without tokens?** `requireSameOrigin` (`server/http/csrf.ts`) checks `Sec-Fetch-Site`, then `Origin`, then `Referer` on every state-changing route including `/auth`; a request with no such header passes only if it carries no session cookie. A 27-case matrix tests it.

37. **Why does `TRUST_PROXY` default to 0?** With `trust proxy = 1` and no proxy, a client could set `X-Forwarded-For` and become any IP, bypassing rate limits (S-3). A test proves a forged header cannot change the limiter key at 0.

38. **How are provider keys protected?** Envelope encryption: AES-256-GCM with a random data key, wrapped by the 32-byte master key from `ARCWISE_ENCRYPTION_KEY` (`server/engine/gate/crypto.ts`). Without the master key, keys cannot be saved.

39. **What security weakness would you fix first?** CSP still allows `'unsafe-inline'` scripts because of Next.js bootstrap scripts and the inline landing pages; next step is nonces.

### 2.5 Statistics and evaluation

40. **What is non-inferiority?** Instead of asking "are they equal?", ask "is the candidate not worse than the baseline by more than a margin delta declared in advance?". H0: mean difference ≤ -delta. Validated only if the one-sided lower bound is above -delta (`server/engine/gate/noninferiority.ts`).

41. **Why 183 inputs for a 2-point margin?** With zero disagreements in n inputs, the exact 97.5% upper bound on the disagreement rate is `1 - 0.025^(1/n)`. It drops below 2% only when `n ≥ ln(0.025) / ln(0.98) = 182.6`, so 183. At 182 it is 2.0065 points; at 183, 1.9956.

42. **What was wrong with the old gate?** It bootstrapped the mean difference; with identical outputs every resample is 0, so the interval was `[0, 0]` and the gate passed at n=50, when the true disagreement could still be 7.11 points (audit C-1).

43. **Exact bound or Newcombe, which is used?** Exact (Clopper-Pearson based) when there are fewer than 10 discordant pairs; Newcombe's paired Wilson method otherwise. Both are computed and stored in `details`.

44. **Why three outcomes?** "Not proven better" is not "proven worse". `failed` needs the upper bound below -delta; `inconclusive` covers small samples, more than 5% failed calls, or an interval straddling the margin.

45. **How do you handle continuous scores?** Zero variance uses a bounded-range exact bound; n < 30 uses a t bound; otherwise a BCa bootstrap with 4,000 seeded resamples, falling back to t or percentile on degenerate resamples.

46. **What is the main weakness of your test?** Power: the exact conditional bound is conservative, so an identical candidate with about 4 discordant pairs in 400 validates only about 37% of the time (measured in `tests/evaluation`). There is also no multiple-comparison correction across recommendations.

47. **Why is "agreement" not "accuracy"?** Without labels, a candidate that is right where the baseline was wrong counts as a disagreement. The metric is named `agreement` and the summary says so (audit C-5).

48. **How is the false-validation rate checked?** A seeded Monte-Carlo with 2,000 runs per scenario at n=300 and a true degradation equal to the margin; the rate stays at or below alpha plus 0.012. A simulation, binary outcomes only.

### 2.6 AST parsing and graphs

49. **Why the TypeScript compiler API without a type checker?** `ts.createSourceFile` gives an exact syntax tree quickly (no `Program`), which is enough for imports, exports, functions and call roots. Type checking a whole foreign repository would be slow and need its dependencies.

50. **Why tree-sitter for Python, and why pin 0.25.10?** It is a robust incremental parser with a prebuilt WASM grammar. Versions 0.26 and 0.27 are ABI-incompatible with the prebuilt grammars in `tree-sitter-wasms` (verified during the upgrade). If init fails, a heuristic parser takes over and nodes are marked `parser: 'heuristic'`.

51. **How do you resolve imports?** `server/engine/analysis/resolve.ts`: relative paths with ESM extension mapping, nearest tsconfig/jsconfig with `extends` and `paths`, package.json and pnpm workspaces with `exports` conditions, Node builtins, Python packages and stdlib. Every edge has a certainty: `resolved`, `heuristic` or `unresolved`.

52. **Why iterative Tarjan?** Recursive Tarjan can overflow the stack on long chains; the iterative version with typed arrays handles a 10,000-file chain (tested). Type-only imports are excluded because they are erased at runtime.

53. **How do you draw 5,000 files?** You do not. `buildGraphView` and the client's `components/graph/cluster.ts` cap the map at 300 nodes by clustering directories with greedy refinement and say so in a banner.

### 2.7 Cost engine

54. **How is a call site's cost estimated?** `(fresh x P_in + cached x P_cached + written x P_write + output x P_out) / 1e6` per call, times requests per month. Input = static prompt tokens + 250 assumed user tokens; output = min(max_tokens, 20 for classification or 400 otherwise); volume = 10,000/month unless the user or a usage file says otherwise (`server/engine/tokenwise/costmodel.ts`).

55. **Why not use `max_tokens` as the expected output?** A 4,096 cap is a ceiling, not an expectation; pricing it would overstate cost by about 10x.

56. **How trustworthy are the prices?** 40 entries; 30 were read from provider pages on 2026-12-09 and 10 are marked unverified. `npm run pricing:check` exits 1 while any entry is unverified or older than 30 days, by design. There is no prefix guessing: an unknown model has no price.

57. **How do you detect LLM calls?** For TS/JS, AST callee-path matching with provider evidence (so `prisma.messages.create` is not Anthropic); for Python and others, regex. Loops are detected structurally (`server/engine/tokenwise/astdetect.ts`).

### 2.8 Frontend

58. **What changed in the UI for honesty?** One label vocabulary in `components/labels.ts`; validated and estimated money shown side by side, never summed; volume basis shown ("10,000 calls/month (assumed)"); unverified price badge; "Verified/Proven" removed.

59. **What accessibility work was done?** Landmarks, labelled inputs, an ARIA combobox for file search, `aria-live` progress, focus-trapped dialogs, reduced-motion support, contrast checked in tests (`tests/ui/`).

### 2.9 Testing

60. **How many tests and what kinds?** 55 files, 1,221 tests: 1,212 passed, 9 skipped (7 need live Redis, 2 need symlink privilege). Unit, property-based (redaction), fixture-driven (rules, sample projects), contract (queue), PGlite-backed DB, Monte-Carlo (statistics) and end-to-end API tests.

61. **What does the integration suite prove?** Over the real runtime with in-memory PGlite: signup and login, CSRF refusal, 401/404 shapes, analysis persistence, SSE in both shapes, cross-user 404s, cancel, idempotency, retry re-save, redaction of planted secrets in storage and model requests, the consent gate, the gate returning inconclusive at n=100, pagination, ops endpoints, limits and 429s (`tests/integration/app.test.ts`).

62. **How do you keep the methodology document honest?** `tests/evaluation/methodology-examples.test.ts` asserts every worked-example number in `docs/EVALUATION_METHODOLOGY.md`.

### 2.10 Trade-offs and honest limitations

63. **What is not done?** Neon migrations and live tests; Redis/BullMQ live runs; two-process deployment; live LLM, OAuth, github.com, OSV; CI never run; symlink tests on Linux; end-to-end and real-repository benchmarks (being added in the same release); a measured false-positive rate for the rules.

64. **What would you do differently?** Put quality-gate experiments on the durable job queue from the start; expose the paged graph API to the UI instead of the whole document; parse each repository once instead of twice; persist GitHub tokens encrypted; design the API contract first and generate the client.

65. **Biggest trade-off you made?** Keeping legacy response shapes so the UI kept working during the backend rewrite. It cost a translation layer (`server/services/legacyMap.ts`, the legacy SSE rewrite) but let every phase ship with the app running.

66. **Why run TypeScript with `tsx` in production?** Simplicity: no separate server build. The cost is startup time and `tsx` as a runtime dependency (audit R-9, documented rather than hidden).

## 3. Resume bullets (only verifiable numbers)

- Rebuilt a code-intelligence platform (Express, Next.js, PostgreSQL/Drizzle, BullMQ) into separate web and worker processes with a database-backed job lifecycle (atomic claims, heartbeats, classified retries, cancel, stale recovery) and SSE progress.
- Replaced a flawed bootstrap "quality gate" with a one-sided non-inferiority test (exact Clopper-Pearson and Newcombe bounds, minimum sample size of 183 for a 2-point margin, three outcomes), with every worked example asserted by tests.
- Designed a 19-table PostgreSQL schema with 24 query-specific indexes, ownership enforced in SQL, keyset pagination and a transactional, retry-safe results writer; generated migrations applied to PGlite in tests.
- Built an AST analysis engine (TypeScript compiler API, tree-sitter) with config-aware import resolution and iterative Tarjan cycle detection, benchmarked at 2,478 ms for a 5,084-file synthetic repository (one run, `docs/BENCHMARKS.md`).
- Wrote 18 deterministic security and reliability rules with 65 positive and 61 negative fixture files, plus secret redaction verified by a seeded property test.
- Hardened ingestion of untrusted repositories (URL and ref allow-lists, scrubbed git environment, live size watchdog, symlink-refusing reads) and the HTTP surface (server-side sessions, same-origin checks, CSP, rate limits).
- Grew the test suite from 50 tests in 2 files to 1,221 tests in 55 files (1,212 passing, 9 skipped for live Redis or symlink privilege).

## 4. Numbers and how they were obtained

| Number                            | Command or source                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 55 files, 1,212 passed, 9 skipped | `npx vitest run` on this branch while writing the docs                                                              |
| 50 tests in 2 files (baseline)    | `docs/ENGINEERING_AUDIT.md`                                                                                         |
| 19 tables, 24 indexes             | `grep -c "CREATE TABLE" drizzle/0000_init.sql`; `grep -c "CREATE INDEX\|CREATE UNIQUE INDEX" drizzle/0000_init.sql` |
| 18 rules                          | `SECURITY_RULES` in `server/security/rules/index.ts`                                                                |
| 65 / 61 fixture files             | files under `fixtures/security/*/positive` and `fixtures/security/*/negative`                                       |
| 40 / 30 / 10 price entries        | counts of `"id"` and `"verification"` values in `server/engine/tokenwise/pricing.json`                              |
| 183, 7.11, 37%                    | `docs/EVALUATION_METHODOLOGY.md`, asserted in `tests/evaluation/`                                                   |
| Benchmark rows                    | `docs/BENCHMARKS.md` (one run each, synthetic repositories, one machine)                                            |
