# Arcwise: the complete guide

This guide explains Arcwise from scratch: what it does, how a request flows through it, what every important file does,
why each technology was chosen, and how the statistics work. It describes only what is built on this branch. Where
something is implemented but not verified, it says so. Mermaid diagrams were checked by reading; they were not rendered.

## 1. What Arcwise does, in plain words

You give Arcwise the address of a public GitHub repository (or pick a bundled sample). Arcwise copies the code into a
temporary folder, **reads it without running it**, deletes the copy, and shows you:

1. **A map.** Every source file is a dot; every import is a line between dots. Groups of files that import each other in a circle (import cycles) are highlighted. Big repositories are grouped into folders so the map stays readable (at most 300 dots).
2. **Risks.** Places in the code that match one of 18 rules: a password typed into the code, an SQL query glued together from strings, a shell command built from user input, a call to an AI model with no output limit, an empty `catch` block, and so on. Each finding points at a file and line range and says whether the code alone proves the problem (**confirmed**) or whether it depends on data Arcwise cannot see (**potential**).
3. **AI calls and their cost.** Every place the code calls an AI model (OpenAI, Anthropic, Google, the Vercel AI SDK, LangChain, LiteLLM, or an HTTP call to a known model host), which model it uses, how big its prompt is, and an **estimated** monthly cost. Then ideas to spend less: a cheaper model, prompt caching, batching, trimming a bloated prompt, removing a redundant call.
4. **Proof, when you ask for it.** For an idea such as "use a cheaper model here", Arcwise can replay real inputs through the current and the cheaper version using your own API key and run a statistical test. The answer is **validated**, **inconclusive** or **failed**. Until then, a saving is only an **estimate**.

Optionally, if the server has a Claude API key **and** you tick the consent box for that analysis, Arcwise asks the model
to write plain-English summaries of files and to review risky code. Without consent nothing is sent to any model.

## 2. The system at a glance

```mermaid
flowchart LR
  U["You, in a browser"] --> W["Web process<br/>Express + Next.js<br/>server/index.ts"]
  W --> DB[("PostgreSQL<br/>(PGlite locally, Neon in production)")]
  W --> Q{{"Job queue<br/>in-process or BullMQ on Redis"}}
  Q --> K["Worker<br/>server/worker.ts or in-process"]
  K --> G["github.com (git clone)"]
  K --> DB
  K --> B{{"Progress bus<br/>in-process or Redis pub/sub"}}
  B --> W
  W -->|"live progress (SSE)"| U
  K -.->|"only with consent and a server key"| M["Claude API"]
```

There are two ways to run it:

- **Embedded mode** (no settings at all): one process does everything, the database is PGlite (real PostgreSQL compiled to WebAssembly, stored in `.data/pglite`), the queue lives in memory. This is how you develop, and how the integration tests run.
- **Production-shaped mode** (`DATABASE_URL` and `REDIS_URL` set): a web process and one or more worker processes share a Postgres database and a Redis. This mode is implemented but has **not been run against real Postgres or Redis** yet.

## 3. End-to-end workflow, with a worked example

### 3.1 The real numbers for the `helpdesk` sample

The `helpdesk` sample (`fixtures/helpdesk/`) is a small TypeScript help-desk app with six AI calls. For this guide, the
real pipeline was run on it offline (no model, network disabled) with a small scratch script (not committed) that calls the
same functions as `tests/fixtures.test.ts`, run with `npx tsx <script>` from the repository root:

```ts
const a = newAnalysis('sample/helpdesk', 'main', 'fixture'); // server/engine/pipeline.ts
await runPipeline(a, {
  load: () => loadFixture(path.resolve('fixtures', 'helpdesk'), { maxFiles: 20000, maxMb: 500 }), // server/engine/source.ts
  save: async () => {},
  emit: () => {},
  llm: new NullLlm(), // server/engine/llm.ts
  fetchImpl: offline, // a fetch that always rejects
});
// then count a.graph.nodes, a.graph.edges, a.findings, a.callSites, a.recommendations
```

Result (one run on the documentation machine):

| What              | Value                                                                                                                                                                                                                      |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status            | `done`, in 465 ms                                                                                                                                                                                                          |
| Stages            | clone done, parse done, map done, **explain skipped** (no model), risk done, cost done, assemble done                                                                                                                      |
| Overview          | TypeScript codebase built with Next.js, OpenAI SDK and Anthropic SDK; 18 source files (3 interface, 6 service, 6 AI, 3 data), 261 lines                                                                                    |
| Map               | 18 nodes (files), 25 links (imports). The repository also has one test file, which is not drawn                                                                                                                            |
| Findings          | 15: 3 high, 11 medium, 1 low. By rule: `ARC-LLM-003` x5, `ARC-REL-004` x4, and one each of `ARC-SEC-001`, `ARC-SEC-002`, `ARC-LLM-001`, `ARC-LLM-002`, `ARC-REL-001`, `ARC-REL-002`                                        |
| AI call sites     | 6: `classifyTicket`, `routeTicket`, `sentimentCheck`, `summarizeThread` (OpenAI `gpt-4o`), `embedArticles` (OpenAI `text-embedding-3-small`, in a loop), `draftReply` (Anthropic `claude-sonnet-4-20250514`)               |
| Recommendations   | 11, all `unvalidated`: model-fit x3, batching x2, and one each of prompt-caching, prompt-bloat, output-cap, context-trimming, redundant, structured-output                                                                 |
| Example estimates | prompt caching on `draftReply`: 199.88 to 303.43 USD/month; trimming its bloated prompt: 142.98 to 285.96 USD/month; cheaper model for `classifyTicket`: 9.55 to 9.71 USD/month. All at the **assumed** 10,000 calls/month |

The same counts (18 nodes, 25 links, 15 findings, 6 call sites, 11 recommendations, all unvalidated) were observed when
the real server was driven with curl in embedded mode (`docs/IMPLEMENTATION_PROGRESS.md`, "Integration"). The expected
findings and call sites for this sample are pinned in `fixtures/helpdesk/expected.json` and checked by
`tests/fixtures.test.ts`.

What the findings mean, for example: `ARC-SEC-001` is a hard-coded secret in `fixtures/helpdesk/lib/legacyMailer.ts`
line 2 (shown masked); `ARC-SEC-002` is SQL built from strings in `fixtures/helpdesk/lib/db/ticketRepo.ts` line 10;
`ARC-LLM-001` is the `draftReply` call with no `max_tokens`; `ARC-REL-001` is an empty `catch` in
`fixtures/helpdesk/lib/slaTimer.ts`.

### 3.2 What happens, step by step

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant W as Web process
  participant D as Database
  participant Q as Queue
  participant K as Worker
  B->>W: POST /auth/signup (email, password)
  W->>D: insert user, insert session (token hash)
  W-->>B: Set-Cookie aw_session
  B->>W: POST /api/analyses {"fixture":"helpdesk"}
  W->>D: insert repository and analysis (queued), store consent, audit event
  W->>Q: enqueue analysis id
  W-->>B: 202 {"id": "...", "created": true}
  B->>W: GET /api/analyses/:id/events
  W-->>B: snapshot (queued)
  Q->>K: run job
  K->>D: claim: queued to running
  K->>K: load source, parse, map, risk, cost
  K->>D: save all results in one transaction, then completed
  K-->>W: progress events (bus)
  W-->>B: progress frames, then done
  B->>W: GET /api/analyses/:id
  W->>D: read rows
  W-->>B: the analysis document
```

1. **Sign in.** `POST /auth/signup` hashes the password with scrypt (`server/authn/password.ts`) and creates a server-side session; only a SHA-256 of the session token is stored (`server/authn/session.ts`).
2. **Start an analysis.** `POST /api/analyses` passes the same-origin check, the per-user rate limit and zod validation. `server/services/analyses.ts` validates the GitHub URL and branch against strict allow-lists, inserts the analysis with status `queued`, records your consent choice, writes an audit event, and enqueues the job. An `Idempotency-Key` header makes retries of this request safe.
3. **The worker claims the job.** `runJob` (`server/queue/runJob.ts`) flips the row from `queued` to `running` with a single conditional `UPDATE`; only one worker can win.
4. **Load the source.** Samples are read from `fixtures/`; GitHub repositories are cloned by a hardened `git clone` (`server/engine/source.ts`, `server/security/gitFetch.ts`) that is killed if it grows past the size or file limits.
5. **Parse.** Each file is parsed into facts (imports, exports, functions, classes, calls) with the TypeScript compiler API or tree-sitter (`server/engine/analysis/`).
6. **Map.** Imports are resolved to files (with tsconfig paths, workspaces and Python packages), cycles are found with Tarjan's algorithm, and files get a layer (interface, service, AI, data, config).
7. **Explain.** With consent and a server key, a model writes summaries; otherwise summaries come from the structure and this stage is `skipped`.
8. **Risk.** The 18 rules run (`server/security/engine.ts`); OSV is asked about known-vulnerable dependencies when the repository has lockfiles; with consent, a model reviews risky files and its findings are kept only if they quote real lines.
9. **Cost.** AI calls are detected (`server/engine/tokenwise/detect.ts`), priced from `server/engine/tokenwise/pricing.json`, and recommendations are generated (`server/engine/tokenwise/analyzers.ts`). Prompt text is redacted.
10. **Save.** Everything is written in one database transaction (`saveAnalysisResults`); the job becomes `completed`; a progress event is published.
11. **Watch.** The browser has been listening on server-sent events; it receives the stages as they finish and finally `done`.
12. **Read.** `GET /api/analyses/:id` rebuilds the full analysis document from the tables for the UI.

### 3.3 Job states

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: a worker claims it
  queued --> cancelled: you cancel before it starts
  running --> completed: all stages finished and saved
  running --> queued: temporary failure (retry with backoff), worker shutdown, or worker crash noticed by recovery
  running --> failed: permanent failure, or attempts used up
  running --> cancelled: you cancel while it runs
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

Permanent failures include a repository over the size limit, an invalid source, or a programming error; these are not
retried, so a bug does not burn time or LLM budget three times.

## 4. File structure

Only the important files are listed. The full list is `git ls-files`.

```text
app/                         Next.js pages
  a/[id]/page.tsx            analysis workspace
  a/[id]/report/[vid]/       validation report inside the workspace
  r/[vid]/page.tsx           public, shareable validation report
  signin/, start/            sign-in and start pages
components/
  workspace/                 workspace shell, drawer, dialogs, lists
  graph/                     clustering (cluster.ts), cycles, search and filters (query.ts), map view, controls
  Graph2D.tsx                canvas force layout of the map
  labels.ts                  the single vocabulary: estimated, measured, validated, inconclusive, failed, testing
  findings.ts, history.ts    finding filters and sorting, analysis history
  net.ts                     fetch wrapper that keeps HTTP status
lib/
  types.ts                   the Analysis document and shared types
  savings.ts                 headline savings: estimated range vs validated amount, never summed
  client.ts                  browser API client
server/
  index.ts                   web process entry
  worker.ts                  worker process entry
  runtime.ts                 composition root, run modes, startWorker, shutdown
  config/env.ts              validated configuration
  routes/                    index.ts (middleware order), api.ts, auth.ts, ops.ts
  api/schemas.ts             zod schemas for every request
  http/                      errors, validation, request id, logger, security headers, CSRF, rate limits
  authn/                     passwords, sessions, throttle, auth router
  services/                  analyses, analysisJob (the job processor), evaluation, costEdits, assembler, legacyMap
  queue/                     runJob, in-memory and BullMQ queues, progress bus, SSE, recovery, backoff, errors
  db/                        schema.ts (19 tables), client.ts, migrate.ts, repositories/
  security/                  repoUrl, gitFetch, paths, rule engine, rules/, redact, stableId
  engine/
    pipeline.ts              the analysis stages
    source.ts                clone, walk, readText
    analysis/                tsParser, pyTreeSitter, pyHeuristic, resolve, graph (Tarjan), graphView
    parse.ts                 compatibility layer over analysis/
    explain.ts, llm.ts       optional model summaries, the Llm interface and the untrusted-data notice
    risk/                    rules facade, OSV, LLM review
    tokenwise/               detect, astdetect, pricing (+ pricing.json), costmodel, analyzers, optimise, usage
    gate/                    noninferiority, scoring, evaluate, replay, inputs, ledger, crypto
drizzle/0000_init.sql        generated SQL migration
scripts/                     migrate-json-to-db.ts (legacy importer), bench/generateRepo.ts (benchmark)
fixtures/                    sample apps with expected.json; security rule fixtures; analysis fixtures
tests/                       Vitest suites by area, plus integration/ (real app over PGlite)
.github/workflows/ci.yml     CI (not run yet)
```

### Key functions

| Function                         | File                                   | What it does                                                              |
| -------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| `loadEnv`                        | `server/config/env.ts`                 | Parses and checks every setting; decides `dbMode` and `queueMode`         |
| `createRuntime`                  | `server/runtime.ts`                    | Wires database, queue, bus and services; `startWorker` and `shutdown`     |
| `buildApp`                       | `server/routes/index.ts`               | Express app with middleware in a fixed, security-relevant order           |
| `createAnalysesService().create` | `server/services/analyses.ts`          | Validates input, inserts the analysis, records consent, enqueues          |
| `createAnalysisProcessor`        | `server/services/analysisJob.ts`       | The job: load source, run pipeline, map errors to retry policy, save      |
| `runJob`                         | `server/queue/runJob.ts`               | Claim, heartbeat, timeout, cancel, classify, terminal transition, publish |
| `streamProgress`                 | `server/queue/sse.ts`                  | Server-sent events with snapshot first and no gaps                        |
| `runPipeline`                    | `server/engine/pipeline.ts`            | The stages and redaction rules                                            |
| `loadGithub`, `walkRepo`         | `server/engine/source.ts`              | Hardened clone and walk                                                   |
| `resolveInside`                  | `server/security/paths.ts`             | Safe path join that refuses symlinks                                      |
| `analyzeFiles`, `buildGraphView` | `server/engine/analysis/`              | Facts, edges, cycles; capped map                                          |
| `runSecurityRules`               | `server/security/engine.ts`            | Runs the 18 rules, assigns stable ids, down-ranks tests, caps output      |
| `redactSecrets`, `redactForLlm`  | `server/security/redact.ts`            | Mask secrets for display; replace them before anything goes to a model    |
| `detectCallSites`, `recommend`   | `server/engine/tokenwise/`             | Find AI calls; propose savings with explanations                          |
| `priceFor`, `costPerCall`        | `server/engine/tokenwise/pricing.ts`   | Look up a model price (no guessing); compute cost                         |
| `runEvaluation`                  | `server/engine/gate/evaluate.ts`       | Replay inputs on both versions with retries, timeouts and a cost ceiling  |
| `evaluateNonInferiority`         | `server/engine/gate/noninferiority.ts` | The decision: validated, inconclusive or failed                           |
| `saveAnalysisResults`            | `server/db/repositories/analyses.ts`   | One-transaction, retry-safe write of all results                          |

## 5. Data model

19 tables. The ER diagram with every table is in `docs/DATABASE_SCHEMA.md`; the core is:

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ analyses : owns
  repositories ||--o{ analyses : "analysed by"
  analyses ||--o{ source_files : contains
  analyses ||--o{ dependency_edges : contains
  analyses ||--o{ findings : contains
  analyses ||--o{ llm_call_sites : contains
  llm_call_sites ||--o{ recommendations : "improved by"
  recommendations ||--o{ evaluation_experiments : "tested by"
  evaluation_experiments ||--o{ evaluation_samples : records
```

The analysis row is also the job record (status, attempts, heartbeat). Deleting an analysis deletes everything under it.

## 6. Technologies and why they were chosen

| Technology                                   | Used for                      | Why                                                                                              | Alternatives considered or possible                |
| -------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Node.js 22 + TypeScript                      | everything                    | one language front to back; the TypeScript compiler API doubles as the JS/TS parser              | Go or Python backend (would lose the shared types) |
| `tsx`                                        | running the server            | no build step for the server; same code in dev and production                                    | compiled `tsc` output (documented follow-up)       |
| Express 5                                    | HTTP API                      | explicit middleware order for security controls; Express 5 forwards rejected promises            | Fastify, Next.js route handlers                    |
| Next.js 15 + React 19                        | UI                            | existing UI; served by the same Express server so one origin                                     | a separate SPA                                     |
| PostgreSQL                                   | storage                       | relational data with ownership, constraints, transactions, keyset pagination                     | the old JSON files (lost updates, no paging)       |
| Neon                                         | hosted Postgres (target)      | serverless Postgres with a pooled endpoint; **not yet connected**                                | any managed Postgres                               |
| PGlite                                       | embedded database and tests   | real Postgres semantics with no server; same schema and migrations                               | SQLite (different SQL), Docker Postgres (not used) |
| Drizzle ORM + drizzle-kit                    | schema and migrations         | SQL-first, readable migrations, no codegen step, works on both drivers                           | Prisma                                             |
| Redis + BullMQ                               | job transport, pub/sub        | mature retries and delayed jobs; Redis pub/sub for cross-process progress; **not yet run live**  | Postgres-only queue (`SKIP LOCKED`), SQS           |
| Server-sent events                           | live progress                 | one-way updates over plain HTTP, automatic reconnect, `Last-Event-ID`                            | WebSockets (two-way, more moving parts)            |
| web-tree-sitter 0.25.10                      | Python parsing                | robust parser with a prebuilt WASM grammar; pinned because 0.26/0.27 break the prebuilt grammars | Python's own `ast` (needs a Python runtime)        |
| zod                                          | config and request validation | one schema gives runtime checks and types                                                        | hand-written checks (the old code)                 |
| helmet, express-rate-limit, rate-limit-redis | headers, limits               | well-tested middleware                                                                           | custom code                                        |
| pino                                         | logs                          | structured JSON logs with built-in redaction                                                     | console logging                                    |
| Vitest, supertest                            | tests                         | fast TypeScript tests; supertest drives the real Express app                                     | Jest                                               |
| Anthropic SDK                                | optional model                | the only server-side model integration; behind the `Llm` interface                               | any provider via the same interface                |

## 7. The statistics, explained simply

### 7.1 The question

You want to switch a call from an expensive model to a cheap one. The cheap one is fine **if it is not meaningfully worse**.
"Meaningfully" is a number you choose **before** testing, called the margin `delta`, in score points out of 100. With
`delta = 2` you are saying: "I accept the cheap model if it gets at most 2 answers in 100 worse."

This is a **non-inferiority** test. It does not try to prove the two models are equal (that is impossible); it tries to
prove the cheap one is **not worse by more than 2 points**.

### 7.2 Why perfect agreement on a few inputs is not enough

Suppose you try 50 inputs and the cheap model agrees with the expensive one on all 50. Feels convincing. But if the true
disagreement rate were 7%, the chance of seeing zero disagreements in 50 tries is `0.93^50`, about 2.6%. So 50 clean
results cannot rule out a 7-point problem. The exact statement is: with 97.5% confidence, the true disagreement rate is
below `1 - 0.025^(1/n)`. That gives:

| Inputs (n), all agreeing | Worst plausible disagreement (points) |
| -----------------------: | ------------------------------------: |
|                       50 |                                  7.11 |
|                      100 |                                  3.62 |
|                      200 |                                  1.83 |
|                      500 |                                  0.74 |

The old Arcwise gate passed at n=50 because its bootstrap interval of 50 zeros is `[0, 0]`. That was the critical audit
finding C-1.

### 7.3 Why 183 inputs for a 2-point margin

We need the worst plausible disagreement to be below 2 points:

```text
1 - 0.025^(1/n) < 0.02   ⇔   n > ln(0.025) / ln(0.98) = 182.6   ⇒   n = 183
```

At 182 inputs the bound is 2.0065 points (just over the margin); at 183 it is 1.9956 (just under). Below this minimum, the
gate can never say `validated`, whatever the data. For other margins: 1 point needs 368 inputs, 5 points needs 72.

### 7.4 The three answers

```mermaid
flowchart TD
  S["Scores for each input:<br/>baseline and candidate"] --> D["Differences d = candidate - baseline"]
  D --> B["One-sided 97.5% bounds on the mean difference"]
  B --> F{"Upper bound below -delta?"}
  F -- yes --> FAIL["failed: demonstrably worse"]
  F -- no --> E{"More than 5% of calls failed?"}
  E -- yes --> INC["inconclusive"]
  E -- no --> N{"Fewer usable inputs than minN?"}
  N -- yes --> INC
  N -- no --> L{"Lower bound above -delta?"}
  L -- yes --> VAL["validated"]
  L -- no --> INC
```

### 7.5 A worked example from the methodology

From `docs/EVALUATION_METHODOLOGY.md`, Example 2 (numbers asserted by `tests/evaluation/methodology-examples.test.ts`):
300 inputs, margin 3 points. 295 times both models were right, 4 times only the baseline was right, once only the
candidate was right.

- Mean difference: (1 - 4) / 300 = -1.00 point. On average the candidate looks only 1 point worse, inside the 3-point margin.
- But only 5 inputs disagreed. With fewer than 10 such "discordant pairs", Arcwise uses the conservative exact bound: the lower bound is -4.18 points.
- -4.18 is below -3, so non-inferiority is **not** shown. The upper bound (2.22) is above -3, so it is **not failed** either.
- Decision: **inconclusive**. Collect more inputs; do not widen the margin after seeing the data.

Example 3 for contrast: 400 inputs, 25 baseline-only right, 15 candidate-only right, margin 6. With 40 discordant pairs the
Newcombe method is used; its lower bound -5.73 is above -6 and n = 400 is above the minimum of 60, so the decision is
**validated**.

The integration test does the same with 100 replayed inputs that all agree: the answer is `inconclusive`, because 100 is
below 183.

### 7.6 Honest limits of the test

The result only speaks for the inputs you tested; synthetic inputs are weaker evidence; the exact bound is conservative
(an identical candidate with a few disagreements validates only about 37% of the time at n=400); without labels the
metric is agreement, not accuracy; several recommendations tested on the same inputs are not corrected for multiple
comparisons. Full list: `docs/EVALUATION_METHODOLOGY.md`, section 9.

## 8. Glossary

| Term                  | Meaning                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------- |
| Analysis              | One run of Arcwise on one repository and branch; also the job record                         |
| Call site             | A place in the code that calls an AI model; id `path#function`                               |
| Certainty             | How sure an import edge is: `resolved`, `heuristic` or `unresolved`                          |
| Confirmed / potential | A finding the code alone proves / one that depends on data flow Arcwise cannot see           |
| Consent               | The per-analysis choice to allow sending redacted code to the configured model               |
| Cycle                 | Files that import each other in a loop (a strongly connected component)                      |
| Delta (margin)        | How many score points of quality loss you accept, chosen before the test                     |
| Discordant pair       | An input where exactly one of the two versions was right                                     |
| Embedded mode         | Single process, PGlite, in-memory queue; no configuration                                    |
| Estimated             | Computed from assumptions (token estimates, 10,000 calls/month), not from measurements       |
| Fingerprint           | Stable id of a finding (rule + file + normalised evidence), so feedback survives line shifts |
| Heartbeat             | A timestamp the worker updates every few seconds; an old heartbeat means the worker died     |
| Inconclusive          | Not enough evidence to say validated or failed                                               |
| minN                  | The smallest sample that could ever validate for a given margin (183 for 2 points)           |
| Non-inferiority       | "Not worse by more than delta"                                                               |
| PGlite                | PostgreSQL compiled to WebAssembly, running inside the Node process                          |
| Redaction             | Replacing secrets in text before storing, showing or sending it                              |
| SSE                   | Server-sent events: a long HTTP response the server writes progress into                     |
| Validated             | The non-inferiority test passed with enough inputs and few failures                          |

## 9. FAQ

**Does Arcwise run my code?** No. It clones, reads and deletes. Git hooks are disabled and symlinks are checked out as plain text.

**Does my code go to an AI model?** Only if the server operator configured a key **and** you gave consent for that analysis. What is sent is redacted first.

**Can it analyse private repositories?** No. Only public `https://github.com/<owner>/<repo>` URLs and the bundled samples.

**Are the cost numbers real?** They are estimates unless labelled measured or validated. Ten of the 40 price entries are not yet verified against provider pages, and those carry an "unverified" badge.

**Why does my saving say "inconclusive" when every answer matched?** Because you tested fewer inputs than the minimum for your margin (183 for 2 points). See section 7.

**What happens if the worker crashes?** The job's heartbeat stops; within about 30 seconds plus one recovery sweep it goes back to the queue and another worker picks it up.

**Can I cancel an analysis?** Yes, `POST /api/analyses/:id/cancel` or the Cancel button. A queued analysis is cancelled at once; a running one stops at the next check.

**How do I deploy it?** As a web process and a worker process on any Node 22 host with Postgres and Redis. Not with Docker. See `docs/DEPLOYMENT.md`. Production-shaped mode is not yet verified against real services.

**Where are the benchmarks?** `docs/BENCHMARKS.md`. End-to-end rows are being added in the same release; see that file. Case studies are in `docs/CASE_STUDIES.md`, also being added in the same release.

**Where is the API reference?** `docs/API_REFERENCE.md`; a generated OpenAPI document at `/api/docs` is being added in the same release.
