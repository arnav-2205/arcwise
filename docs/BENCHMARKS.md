# Benchmarks

Every number here was produced by a command shown on this page, on the machine below. Nothing is estimated, extrapolated or copied
from another tool. Anything not yet measured is marked **PENDING** with the reason.

## Machine

| | |
| --- | --- |
| CPU | AMD Ryzen 7 8845HS, 16 logical cores |
| RAM | 31.3 GB |
| OS | Windows 11 Home |
| Node | v22.18.0 (TypeScript run through `tsx`) |
| Date | 2026-12-09 |

Timings vary by tens of percent between runs (other processes, cold caches). Treat them as orders of magnitude, not guarantees. They
are one run each, not medians over many runs.

## 1. Code analysis (AST parse, import resolution, graph, cycles)

Command: `npx tsx scripts/bench/generateRepo.ts <files>` (deterministic synthetic repository, seed 42: layered TypeScript services with
path-alias imports, a Python package, and deliberately planted import cycles).

"Parse" is the TypeScript compiler API (`ts.createSourceFile`, no type checker) for TS/JS and web-tree-sitter for Python. "View" builds
the capped graph that the UI receives (300 nodes maximum, directory clusters above that).

| Files | Parse | Resolve | Graph + cycles | View (300-node cap) | Total | Peak RSS | Edges | Cycles found / planted |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| 102 | 187 ms | 15 ms | 4 ms | 5 ms | 206 ms | 199 MB | 417 | 1 / 1 |
| 1,017 | 696 ms | 49 ms | 11 ms | 22 ms | 756 ms | 224 MB | 4,266 | 1 / 1 |
| 5,084 | 2,245 ms | 173 ms | 60 ms | 89 ms | 2,478 ms | 245 MB | 21,327 | 8 / 9 |

Notes:

- About 190 MB of peak RSS is the `tsx` and TypeScript baseline, not the repository.
- At 5,084 files the benchmark reports 8 cycles against 9 planted. I checked this separately: two of the planted pairs share a file, so
  they merge into a single strongly connected component. Across four seeds (1, 7, 42, 2024) no planted pair was missed.
- `unresolved` and `heuristic` edge counts were 0 in all three runs because the synthetic repository only uses imports the resolver
  fully understands. This benchmark says nothing about how often real repositories contain unresolved imports.
- **Synthetic is not real.** The generator is realistic in shape, not in content. Parse time on real code depends on file size and
  syntax mix. Real-repository end-to-end timings are in section 2.

## 2. End-to-end analysis of real repositories (embedded mode)

Date: 2026-12-10, same machine as above. Commands:

```
git clone --depth 1 https://github.com/<owner>/<repo>.git <dir>          # run once per repository, before the benchmark
npx tsx scripts/bench/countFiles.ts <dir> [<dir> ...]                     # code files as the pipeline's walker counts them
npx tsx scripts/bench/e2e.ts <express> <fastapi> <django> <angular> --api 200
```

What runs: the real runtime and Express app in **embedded mode** (in-memory PGlite, in-process queue, one process), served on
127.0.0.1; a user signs up over HTTP and POSTs `/api/analyses`; the job runs every stage and persists every row; numbers are read
back from the job record, the API and the database. No model (NullLlm, no consent), and `fetch` is replaced by one that fails, so
the OSV dependency lookup is skipped with a warning and nothing leaves the machine. Each repository runs in a fresh child process.

How the source is loaded: the checkout is staged (without `.git`, not timed) under one of the sample names in a private fixtures
directory and analysed through the **sample loader** (`loadFixture`: copy into a private temp dir, then walk). The GitHub loader
was not used because it always clones from github.com. So **"Load" below is a local copy + walk, not a network clone**; clone time
from GitHub is not included anywhere on this page.

Repositories were chosen after counting (`countFiles.ts`, which uses the pipeline's own walker). Candidates counted: express 142,
gpt-engineer 84, fastapi 1,243, vite 1,661, nest 2,389, django 2,987, salt 3,305, astro 3,308, angular 6,701, prisma 8,889,
airflow 10,465. No counted repository was closer to 5,000 than angular (6,701), so angular is the large data point.
`facebook/react` could not be checked out on this Windows host (paths longer than 260 characters; `git clone` exit 128).

| Repository @ commit | Code files | Graph nodes / edges | Findings | Call sites | Load (copy + walk) | Parse | Map | Risk | Cost | Persist | Total | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| expressjs/express @ `43fca52` | 142 | 50 / 22 | 0 | 0 | 4,531 ms | 721 ms | 74 ms | 1,049 ms | 1,048 ms | 283 ms | 6,739 ms | 801 MB |
| fastapi/fastapi @ `91a9707` | 1,243 | 564 / 616 | 21 | 0 | 20,658 ms | 5,881 ms | 93 ms | 2,299 ms | 2,295 ms | 3,026 ms | 32,220 ms | 801 MB |
| django/django @ `6cd9637` | 2,987 | 943 / 3,098 | 377 | 0 | 50,593 ms | 21,064 ms | 388 ms | 7,853 ms | 7,833 ms | 9,121 ms | 89,763 ms | 822 MB |
| angular/angular @ `ae9d1a4` | 6,701 | 3,888 / 13,393 | 423 | 0 | 120,531 ms | 17,877 ms | 6,269 ms | 45,553 ms | 45,539 ms | 13,592 ms | 205,353 ms | 1,940 MB |

Reading the table:

- "Code files" is what the load stage reports (tests included). "Graph nodes" excludes test files, as the map does. Graph edges are
  per file pair; the database holds every import edge (express 405, fastapi 4,321, django 12,445, angular 25,139 rows).
- Stage times come from the pipeline's own stage timestamps (each includes the progress write at the end of the stage). "Explain"
  (skipped, no model) and "Assemble" (0 to 3 ms) are left out. **Risk and Cost run concurrently on one thread**, so their intervals
  overlap almost entirely; do not add them. "Persist" is from the end of the last stage to the job's `finishedAt` (one transaction
  writing every row). "Total" is POST to job completed, measured by the client.
- One run each. The Load stage dominates and was the most variable: a standalone `loadFixture` of the express tree took about 1.8 s
  against 4.5 s inside the benchmark. Most of it is file-system work on freshly written files on Windows; that a virus scanner is
  the cause is a guess, not measured. Expect Linux numbers to differ.
- Peak RSS is `process.resourceUsage().maxRSS` for the whole process (runtime, PGlite, HTTP server, analysis). The process was at
  450 to 525 MB right after start-up, before the analysis, so the analysis itself adds roughly 300 MB at up to 3,000 files and about
  1.5 GB at 6,700 files.
- Findings, call sites and documents are what the pipeline produced; their correctness is not assessed here (see
  `docs/CASE_STUDIES.md` for a read-through on AI repositories). None of these four repositories calls an LLM SDK, hence 0 call sites.

### API latency (same runs)

`--api 200`: after each analysis, 200 sequential requests (after 5 unmeasured warm-up requests) to each endpoint, one client,
keep-alive, over localhost to the same single process with **embedded PGlite**. This is latency without concurrency, not
throughput, and it says nothing about Neon/PostgreSQL over a network.

| Analysis of | Document size | `GET /api/analyses/:id` p50 / p95 / max | `GET /api/analyses` (list) p50 / p95 / max |
| --- | ---: | ---: | ---: |
| express (142 files) | 33,964 B | 24.4 / 32.9 / 36.8 ms | 4.6 / 5.2 / 7.5 ms |
| fastapi (1,243) | 485,090 B | 236.6 / 299.2 / 376.2 ms | 4.4 / 5.8 / 7.0 ms |
| django (2,987) | 1,960,863 B | 1,056.3 / 1,208.8 / 1,310.8 ms | 3.4 / 4.5 / 7.1 ms |
| angular (6,701) | 6,656,717 B | 1,539.6 / 1,840.2 / 2,250.3 ms | 3.6 / 6.4 / 8.7 ms |

The single-analysis endpoint returns the whole legacy document (every graph node, edge, finding and call site) and is assembled from
the relational rows on every request, so its latency grows with repository size: over 1 s from about 3,000 files. The paged readers
(`/files`, `/edges`, `/graph`) were not measured.

## 3. Not yet measured (PENDING)

| What | Why it is pending |
| --- | --- |
| Clone time from github.com inside the pipeline (GitHub loader) | the benchmark clones beforehand and uses the local sample loader; the GitHub loader's clone was not timed |
| Concurrent API load (throughput, latency under N parallel clients) | only sequential latency was measured |
| The same end-to-end runs on Linux | only this Windows machine was available |
| Memory and time of the graph UI with thousands of nodes in a real browser | needs the frontend wave |
| PostgreSQL (Neon) query performance | no Neon connection string has been provided; only PGlite (embedded Postgres) has been exercised |
| BullMQ throughput | no Redis is available on this machine |
| LLM call latency and cost | no provider keys are used in tests; cost figures in the product are estimates, not measurements |
