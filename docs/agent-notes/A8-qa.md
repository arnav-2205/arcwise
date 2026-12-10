# A8-qa: end-to-end benchmarks, case studies, browser/security/perf tests, CI

Branch merged first: `upgrade/engineering-v2` at `b5c192c`. Machine for every number below: AMD Ryzen 7 8845HS (16 logical
cores), 31.3 GB RAM, Windows 11 Home (10.0.26300), Node v22.18.0, run on 2026-12-10. Nothing here touched a model, Neon or Redis.

## 1. What was added

| File | Purpose |
| --- | --- |
| `scripts/bench/e2e.ts` | Real-repository end-to-end benchmark: real runtime + Express app in embedded mode (in-memory PGlite, in-process queue, NullLlm, offline fetch) in a fresh child process per repository; signs up over HTTP, POSTs an analysis, measures stage times, persist time, total, peak RSS, counts (API + DB), optional API latency (`--api N`) and JSON dump of findings/call sites (`--dump dir`). |
| `scripts/bench/countFiles.ts` | Counts code files with the pipeline's own walker (`walkRepo`), used to pick repositories by measured size. |
| `playwright.config.ts`, `tests/e2e/app.spec.ts` | Browser e2e: real server on a free port, temp PGlite dir, random per-run test session secret, WORKER_CONCURRENCY=1. 6 tests: sign-up, helpdesk sample to Ready with Sample pill, findings list (ruleId + file:line), map "Find a file", cost labels are "Estimated" and no "verified saving/proven/guaranteed" text, Cancel on a queued analysis. |
| `tests/security/http/app.test.ts` | HTTP-layer security against the complete app: logout revokes the cookie server-side, session fixation (planted cookie never adopted, fresh token per login), `/source` path traversal (8 variants) + NUL byte, 413 on API (25 MB) and /auth (10 kB) bodies, malformed JSON 400 without parser internals, SSE cap (5 open streams, 6th = 429) on the real events route, security headers on 15 response kinds incl. SSE/health/metrics/404/413, no secret reflected in error bodies. Two `it.fails` bug repros. |
| `tests/security/http/devCsp.test.ts` | Production CSP has no `'unsafe-eval'`; `it.fails` repro for the dev-mode CSP bug. |
| `tests/perf/pipeline.perf.test.ts` | Loose regression guards: analyzeFiles + view on 1,017 synthetic files < 30 s; full `runPipeline` (no model, offline) < 90 s; graph view on 5,083 files capped at 300 nodes and < 5 s. |
| `.github/workflows/ci.yml` | Reviewed and fixed (section 6). |
| `docs/BENCHMARKS.md` | End-to-end and API latency sections replace the "not yet measured" rows for those items; Neon/Redis/LLM/browser rows kept PENDING. |
| `docs/CASE_STUDIES.md` | Five real AI repositories, findings checked against the source, honest precision notes. |

`package.json`: `test:e2e` and `test:coverage` already existed; no change needed.

## 2. Commands run and real results

| Command | Result |
| --- | --- |
| `git merge --no-edit upgrade/engineering-v2` | merged, HEAD `b5c192c`; `server/runtime.ts` and `tests/integration` present |
| `npx vitest run --coverage` (final run, after all changes, see section 7) | 58 files, **1,239 passed, 9 skipped, 0 failed** (the count includes 3 `it.fails` repros, which pass while the bugs exist) |
| `npx tsc --noEmit` | exit 0 |
| `npx eslint .` | exit 0, no output |
| `npx prettier --check .` | clean (see section 7 for the final run) |
| `npx playwright install chromium` | downloaded Chromium 159.0.8154.6 (build 1255); the installed builds 1228/1248 did not match Playwright 1.65.2 |
| `npm run test:e2e` (production build + `npm start`) | **6 passed** (1.1 min including the cached build) |
| `E2E_MODE=dev` (`npm run dev`) | fails: the page never hydrates (bug 1) |
| `npx tsx scripts/bench/e2e.ts <express> <fastapi> <django> <angular> --api 200` | all four completed; table in `docs/BENCHMARKS.md` section 2 |
| `npx tsx scripts/bench/e2e.ts <5 AI repos> --dump <dir>` | all five completed; `docs/CASE_STUDIES.md` |
| YAML check: `node -e "require('yaml').parseDocument(...)"` on ci.yml | parsed, 0 errors; jobs quality, e2e, dependencies, secrets, live-integration |

The 9 skipped tests are pre-existing: 7 BullMQ contract tests (need Redis) and 2 symlink tests (need a symlink privilege on Windows).

## 3. Coverage (real, `npx vitest run --coverage`, scope `server/**` + `lib/**` as configured; `server/index.ts`, `server/worker.ts` excluded)

Overall: **lines 91.54% (14,815/16,183), branches 84.56% (5,806/6,866)**, functions 92.32% (866/938), statements 91.54%.
The final run (after the last test edits) gave the same lines and branches 84.56% (5,809/6,869); the per-directory table is from
the first run (json-summary reporter).

| Directory | Files | Lines | Branches |
| --- | ---: | ---: | ---: |
| lib | 3 | 53.0% (71/134) | 96.1% (49/51) |
| server (runtime.ts, cost.ts) | 2 | 75.8% (166/219) | 50.0% (29/58) |
| server/api | 1 | 100.0% (80/80) | 100.0% (3/3) |
| server/authn | 6 | 99.2% (512/516) | 93.6% (249/266) |
| server/config | 1 | 100.0% (93/93) | 89.6% (43/48) |
| server/contracts | 4 | 100.0% (1/1) | 100.0% (3/3) |
| server/db | 7 | 96.0% (603/628) | 91.2% (62/68) |
| server/db/repositories | 6 | 98.5% (1,230/1,249) | 91.0% (292/321) |
| server/engine (top level) | 6 | 90.1% (1,115/1,238) | 83.1% (414/498) |
| server/engine/analysis | 11 | 96.5% (1,817/1,882) | 88.2% (998/1,132) |
| server/engine/gate | 8 | 90.5% (1,226/1,355) | 80.1% (455/568) |
| server/engine/risk | 3 | 74.6% (176/236) | 89.2% (66/74) |
| server/engine/tokenwise | 10 | 90.1% (2,434/2,702) | 84.4% (1,101/1,305) |
| server/http | 8 | 98.9% (268/271) | 94.9% (112/118) |
| server/queue | 11 | 94.1% (1,054/1,120) | 82.2% (360/438) |
| server/routes | 4 | 78.3% (331/423) | 74.1% (80/108) |
| server/security | 7 | 95.2% (753/791) | 90.6% (435/480) |
| server/security/rules | 14 | 92.1% (1,729/1,878) | 86.1% (785/912) |
| server/services | 8 | 84.6% (1,156/1,367) | 65.1% (270/415) |

Not in scope of this number: `components/**`, `app/**` (frontend; partly covered by `tests/ui` unit tests and now by the browser
e2e, which v8 coverage does not measure). Lowest areas worth tests next: `server/services` branches (65%), `server/routes` (78%),
`server/engine/risk` (75%, OSV paths), `lib` (53%).

## 4. Bugs found (reproductions in place, nothing under `server/` or `components/` edited by this agent)

**Resolution by the lead (2026-12-10):** bugs 1, 2 and 3 are FIXED and their `it.fails` reproductions are now ordinary passing tests:
(1) `server/http/securityHeaders.ts` adds `'unsafe-eval'` to script-src only when not in production (a test pins that dev differs
from production by exactly that and nothing else); (2) `SourceQuery` in `server/api/schemas.ts` rejects control characters, and
`server/routes/api.ts` now uses that shared schema instead of a local copy; (3) `server/http/errors.ts` rewrites enum, literal and
discriminator messages so the submitted value is never echoed. Bugs 4, 5 and 6 are NOT fixed (known limitations, listed in
`docs/IMPLEMENTATION_PROGRESS.md`). The text below is the agent's original report.

1. **`npm run dev` UI never hydrates (High for developers).** The development CSP (`server/http/securityHeaders.ts`) has no
   `'unsafe-eval'`; the Next.js dev runtime evaluates strings, so the browser throws "Evaluating a string as JavaScript violates the
   following Content Security Policy directive because 'unsafe-eval' is not an allowed source of script" and the sign-in form
   never renders. Found by Playwright under `npm run dev`. Production build is fine (which is why e2e defaults to it). Repro:
   `tests/security/http/devCsp.test.ts` (`it.fails`). Suggested fix: add `'unsafe-eval'` to script-src only when `!isProd`.
2. **NUL byte in `/api/analyses/:id/source?path=` returns 500 (Low).** Postgres rejects `\u0000` in the parameter; the route
   answers `INTERNAL` and logs a server error instead of a 4xx. No content or internals leak (asserted). Repro: `it.fails` in
   `tests/security/http/app.test.ts`. Fix: reject `\u0000` in `SourceQuery` (or in `validate`).
3. **Enum validation errors reflect the submitted value (Low).** zod's message "Invalid enum value. Expected 'INR' | 'USD',
   received '<value>'" is copied into `error.details`, so a secret typed into an enum field comes back verbatim (also in the
   benchmark: "received 'expressjs-express'"). Repro: `it.fails` in `tests/security/http/app.test.ts`. Fix: map enum issues to a
   message without `received`.
4. **`GET /api/analyses/:id` latency grows with repository size** (not a correctness bug): p50 1.06 s at 2,987 files (1.96 MB
   document) and 1.54 s at 6,701 files (6.66 MB), measured. The legacy document is assembled from all rows per request.
5. **Analysis precision issues** seen on real AI repositories (details and file:line in `docs/CASE_STUDIES.md`): ARC-LLM-001
   "no output limit" fires (labelled confirmed) when `max_tokens` is set through a lookup, variable or `**kwargs`; ARC-LLM-003 can
   miss an enclosing `try`; Python call-site detection matches docstrings; provider attribution pulled to "OpenRouter" by a URL in
   help text; a `fetch` of OpenRouter's model list counted as an LLM call; OpenAI Assistants API (`beta.threads.runs.*`) not
   detected at all.
6. **UI wording for cancelled runs.** The legacy `/api` shape maps `cancelled` to `failed` + "The analysis was cancelled." (A-INT
   decision), so the progress page shows "The analysis stopped" and never reaches its own "The analysis was cancelled" heading.
   The e2e test asserts current behaviour.

## 5. Decisions

- **Benchmark loader.** The API accepts only the built-in sample names, so the benchmark stages each checkout (without `.git`)
  under the sample name `helpdesk` in a private fixtures dir and uses the sample loader. The "Load" stage is therefore a local copy +
  walk, not a GitHub clone; stated in BENCHMARKS.md. The GitHub loader always clones from github.com and was not timed.
- **Cloning.** Repositories were cloned with plain `git clone --depth 1` (PowerShell; the harness refused git targeting paths
  outside the worktree from bash). `facebook/react` failed on this host (paths over 260 characters, exit 128) and was dropped.
  `microsoft/vscode` was cloned but its count did not finish in reasonable time; not used.
- **5,000-file point.** No counted repository fell between 3,308 and 6,701 code files; angular (6,701) is the large point. Stated.
- **e2e mode.** Default is production build + `npm start` (bug 1). The decorative WebGL "world" iframe is replaced with an empty
  page in the tests: in headless Chromium it renders in software and starved the main thread for minutes (observed: first runs
  timed out with the page still on its skeleton). No app behaviour lives in that iframe.
- **Cancel test** creates 6 analyses with WORKER_CONCURRENCY=1 so the last is queued, then cancels it from its progress page.
- **Perf guard bounds** (30 s, 90 s, 5 s) are 5x to 65x the worst observed value: observed 1.3 to 4.6 s, 5.0 to 16.3 s and
  54 to 77 ms (alone vs inside the full suite with coverage, which runs test files in parallel).
- Playwright output goes to the OS temp dir locally (so `prettier --check .` and commits stay clean) and to `test-results/` and
  `playwright-report/` in CI for upload. `.gitignore` was not edited (not mine); it does not list those folders.

## 6. CI review (`.github/workflows/ci.yml`) — unverified on GitHub

I cannot run GitHub Actions; the file parses as YAML (above) and every command in it was run locally except `npm ci`,
`npx playwright install --with-deps`, `npm audit` against the registry and gitleaks.

Changes:
- Removed the separate "security-regression" job: it claimed to "fail if the symlink tests were skipped" but did not check.
  The main job now writes a vitest JSON report and fails if any test whose name mentions "symlink" did not pass (checked locally:
  on Windows the check correctly fails with the skipped test listed).
- Added an `e2e` job: `npx playwright install --with-deps chromium`, `npm run test:e2e` (builds and starts the app), uploads the
  report and traces on failure.
- `live-integration`: the old condition `github.repository_owner != ''` was always true and the comment "never on forks" was not
  enforced. Now manual (`workflow_dispatch`) and `!github.event.repository.fork`. Note `tests/live` does not exist yet, so it is a
  no-op (`--passWithNoTests`).
- gitleaks: passes `GITLEAKS_LICENSE` (required by gitleaks-action v2 for organisation-owned repositories).
- Added `workflow_dispatch` and `NEXT_TELEMETRY_DISABLED`. No Docker anywhere.

## 7. PENDING

- Neon/PostgreSQL performance, BullMQ/Redis throughput, LLM latency/cost, graph UI with thousands of nodes in a browser:
  unchanged PENDING (no services/keys; no large-graph browser measurement was made).
- Clone time from github.com through the pipeline; concurrent API load; the same benchmarks on Linux.
- CI on GitHub: unverified.
- A labelled precision/recall measurement for the rules (the case studies are a read-through, not a rate).
