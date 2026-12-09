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
  syntax mix. Real-repository timings are PENDING (see below).

## 2. Not yet measured (PENDING)

| What | Why it is pending |
| --- | --- |
| End-to-end analysis of a real GitHub repository (clone + all stages) | needs the integrated pipeline run on real repositories, with network access; the integration step is in progress |
| 100 / 1,000 / 5,000-file end-to-end runs through the job queue and database | same |
| API latency and throughput under load | needs the integrated server |
| Memory and time of the graph UI with thousands of nodes in a real browser | needs the frontend wave |
| PostgreSQL (Neon) query performance | no Neon connection string has been provided; only PGlite (embedded Postgres) has been exercised |
| BullMQ throughput | no Redis is available on this machine |
| LLM call latency and cost | no provider keys are used in tests; cost figures in the product are estimates, not measurements |
