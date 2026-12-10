# A4-analysis: static analysis, dependency graph, graph algorithms

Audit findings addressed: **P-1** (regex parsing), **P-2** (import resolution), **P-3** (no cycle detection), **R-8** (graph does not scale: server side).
Nothing here touches the network, an LLM or a database.

## 1. What was built

| File | Responsibility |
|---|---|
| `server/engine/analysis/types.ts` | `AnalysisInput {path,text}`, `AnalyzeOptions`, `AnalyzedFile {facts, localNames}` |
| `languages.ts` | extension to `SourceLanguage`, binary sniffing (NUL in first 8 KiB), line counting, `isConfigFile` |
| `tsParser.ts` | TS/JS facts via `ts.createSourceFile` only (no Program, no checker) |
| `pyTreeSitter.ts` | Python facts via web-tree-sitter 0.25.10; lazy singleton init; `tree.delete()` after every parse |
| `pyHeuristic.ts` | regex + indentation fallback for Python (`parser: 'heuristic'`) |
| `pyStdlib.ts` | embedded list of CPython stdlib top-level modules |
| `resolve.ts` | resolver (relative, tsconfig/jsconfig, workspaces, externals, Python) with explicit certainty; `resolveImportLegacy` for `parse.ts` |
| `graph.ts` | edges, metrics, external usage, **iterative Tarjan** SCC |
| `graphView.ts` | `buildGraphView`: capped, clustered, expandable, focusable view for the UI |
| `analyze.ts` | orchestration: `initCodeAnalysis`, `analyzeFile`, `analyzeRepository`, `analyzeFiles` |
| `index.ts` | barrel |
| `server/engine/parse.ts` | thin compatibility layer (same exports and shapes as before) powered by the analyzer |
| `scripts/bench/generateRepo.ts` | synthetic repo generator and benchmark runner |
| `fixtures/analysis/{monorepo-ts,python-pkg,cycles}` | realistic fixture repos |
| `tests/analysis/*.test.ts`, `tests/analysis/helpers.ts` | 142 tests |

## 2. Public API

```ts
import { initCodeAnalysis, analyzeFiles, analyzeRepository, analyzeFile, buildGraphView } from '../server/engine/analysis';

await initCodeAnalysis();                 // once; true = tree-sitter ready; false = Python falls back to the heuristic parser. Never throws.
const result = analyzeFiles(
  [{ path: 'src/a.ts', text: '...' }, { path: 'tsconfig.json', text: '...' }],   // config files are consumed by the resolver, not analysed as code
  { configFiles: [{ path: 'package.json', text: '...' }] },                       // optional extra configs (e.g. RepoSource.manifests)
);                                         // -> CodeAnalysisResult (contracts/analysis.ts)
const view = buildGraphView(result, { maxNodes: 300, focus: 'src/a.ts', expand: ['dir:src/lib'], includeExternal: true, query: 'auth',
                                      layers: { 'src/a.ts': 'service' }, layerFilter: ['service'] });
```

`parse.ts` (compatibility): `buildStructure(files, configFiles?)` is still synchronous. New optional 2nd argument lets the lead pass tsconfig/package.json/pnpm-workspace.yaml text. New export `initCodeAnalysis(): Promise<boolean>`: the lead should `await` it in the pipeline before `buildStructure`. Until then Python is parsed heuristically (nodes carry `parser: 'heuristic'`); tests cover that.

Compatibility details:
- `extractFunctions` now returns functions and class methods (not classes) with AST line ranges, sorted by start line.
- `extractImports` keeps `{spec,names,line}`; `names` = imported names plus local alias names (superset of the old output). Non-literal dynamic imports are omitted.
- `resolveImport` keeps its old config-free behaviour (relative, `@/` and `~/` to root or `src/`, Python relative/root/src/app). It is used by `tokenwise/detect.ts`.
- `buildStructure`: edges are deduplicated per `from>to` (best certainty wins, `typeOnly` only if every import between the pair is type-only), edges from/to test files are dropped as before, unresolved/external imports do not become edges; `GraphNode.parser`, `GraphNode.inCycle`, `GraphEdge.certainty/kind/typeOnly/line` are filled. `packages` now come from resolved external imports (internal Python packages such as `app.models` are no longer miscounted as third-party packages).

## 3. Design decisions and algorithms

**TS/JS (tsParser).** One recursive visit (depth guard 600) over the syntactic tree. Handles every import/export form in the brief, `require()` and `import()` at any depth (non-literal specifiers are recorded with `literal:false` and never resolved), functions (declarations, arrows/function expressions in `const/let/var`, object literal members), classes and methods (accessors, constructors, arrow properties), CommonJS exports. Call certainty is `resolved` only if the callee root identifier is an import binding or a top-level local symbol; `this.x`, unknown identifiers and member calls on unknown objects are `heuristic`. Calls are capped per file (default 2000). Syntax errors: `parseDiagnostics` (internal TS field) is read through a typed cast; partial results are returned. A tree deeper than the guard is counted as one parse error. `import { type A, type B }` is type-only only when nothing else is imported. `export default <identifier>`, `export { a }` and `module.exports = { a }` mark the local symbol exported.

**Python (pyTreeSitter).** web-tree-sitter 0.25.10 with `tree-sitter-wasms/out/tree-sitter-python.wasm`. Handles `import a.b as c`, `from x import y as z`, relative levels, wildcard, `from __future__` (own node type in the grammar), classes, functions, async defs, methods, nested functions, decorators (recorded as call facts because `SymbolFact` has no decorator field), calls, and `if TYPE_CHECKING:` blocks (imports there are `typeOnly`). Exported = top level and not underscore-prefixed (same rule as before); methods are never exported. Syntax errors = count of ERROR/MISSING nodes. Init failure or no init: heuristic parser (port of the old regex logic extended with classes, methods, multi-line imports, aliases, TYPE_CHECKING and a rough call scan, all calls `heuristic`).

**Resolver.** `createResolver({files, configs})` builds Sets once and indexes configs.
- Relative: exact file, ESM convention (`.js` to `.ts/.tsx`, `.mjs` to `.mts`, `.cjs` to `.cts`, `.jsx` to `.tsx`), appended extensions, `/index.*`. Missing target: `unresolved`. Asset imports (`.css`, `.json`, images, ...) produce no edge at all (they are not code); document this when presenting counts.
- tsconfig/jsconfig: nearest config per file (directory walk with memo); `extends` chains inside the repo (string or array; package-style extends are ignored because they live outside the repo); comments/trailing commas via `ts.parseConfigFileTextToJson`; a child `paths` replaces inherited `paths` (TypeScript semantics); `paths` base is `baseUrl` if set else the config dir; wildcards, longest-prefix match, exact keys, multiple targets (one existing target = `resolved`; several different existing targets = `heuristic`, first wins); `baseUrl` probing for bare specifiers. An alias that matches a non-`*` pattern but finds no file is `unresolved`, not external.
- Workspaces: `package.json` `workspaces` (array or `{packages}`), `pnpm-workspace.yaml` (`packages:` list, `!negations`), glob subset (`*`, `**`). Entry points in order: `exports` (`.` or subpath incl. `*` wildcards and condition objects, order source/types/import/module/require/node/default), `source`, `module`, `main`, `types`, `typings`. Target on disk = `resolved`. A target under `dist|build|lib|out|esm|cjs/` that only exists as `src/...` is `heuristic` (build output is not committed). Subpaths: exports map, then `<pkgdir>/<sub>` (`resolved`), then `<pkgdir>/src/<sub>` (`heuristic`). Workspace package whose entry is not found: `unresolved`.
- External: `node:` prefix and Node builtins resolve to the package name without `node:` (`fs`, `fs/promises` -> `fs`), scoped names keep two segments. Internal-looking specifiers (`@/`, `~/`, `#`, `$lib/`) without a matching config are tried against root and `src/` and marked `heuristic` when found, otherwise `unresolved`.
- Python: relative imports by level (`from . import x` tries submodule `x` first, then the package `__init__`; a self edge is never created). Absolute imports search roots in this order: repo root, the importer's package root (first ancestor without `__init__.py`), `src`, then every top-level directory containing `.py` files (capped at 50). Found at the root or at the importer's package root through an `__init__` chain: `resolved`. Found only through another root, or at several roots: `heuristic`. Stdlib wins unless an internal module with that name exists (then `heuristic`). Top segment internal but target missing: `unresolved`. Otherwise third-party: external, `resolved` package identity. `import a.b.c` requires the full module; no prefix fallback.

**Graph.** One `DependencyEdge` per resolved target of every literal import (`to:null` for external/unresolved). `internalEdgeCount` counts distinct `(from,to)` file pairs (self excluded); `unresolvedImportCount` and `heuristicEdgeCount` count edges. `externalPackages.usedBy` = distinct importing files. Fan-in/out use distinct pairs, ties broken by smaller path.

**Cycles.** Iterative Tarjan with explicit stacks and typed arrays; every SCC with more than one file or a self import is reported, members sorted, list sorted. Cycles are computed over **runtime** edges: `typeOnly` imports are excluded (they are erased at compile time, so a type-only loop is not a runtime cycle). Heuristic edges ARE included (they are plausible edges), unresolved/external edges have no target. A 10,000-file chain is tested.

**Graph view (R-8).** Pure function. If candidate files (after `query`/`layerFilter`) fit in the budget, every file is a node. Otherwise directories are aggregated by greedy refinement: start with the top-level directories, repeatedly split the largest cluster whose children still fit in `maxNodes`. This is a deliberate interpretation of "shallowest depth that fits": a uniform shallowest depth usually collapses a `src/`-rooted repo into one node, so detail is added where it is most useful while the cap is respected; clusters have non-uniform depth. `expand=dir:<path>` (string or array) forces the split of that cluster and its ancestors, even beyond the budget; if the result exceeds `maxNodes` the smallest items are dropped and `droppedFiles` plus `truncated` say so. `focus=<path>` returns the file plus importers/importees (heaviest first, capped), `focus.found=false` for unknown paths. `includeExternal` reserves up to 20% (max 20) of the budget for top packages. Cluster ids are `dir:<path>`, external ids `ext:<name>`. Edges are aggregated per node pair with `weight`, worst `certainty`, `typeOnly` only if all are, `inCycle`; capped by `maxEdges` (default 3000, heaviest kept). Output is fully sorted (deterministic). `truncated` = clustered or anything dropped; `counts` has `totalFiles, totalEdges, shownNodes, shownEdges, shownFiles, droppedFiles, droppedEdges`.

## 4. Tests

```
npx vitest run tests/analysis      # analysis suite only
npx vitest run                     # whole suite
npx tsc --noEmit
npx eslint server/engine/analysis server/engine/parse.ts tests/analysis scripts/bench
npx prettier --check server/engine/analysis server/engine/parse.ts tests/analysis scripts/bench
npx tsx scripts/bench/generateRepo.ts 1000     # benchmark (100 | 1000 | 5000)
```

Results (this machine, run at the end of the work): see section 7 (filled in with the real numbers).

Coverage: table-driven parser cases for each import/export form, type-only, dynamic literal vs variable, require, re-exports, JSX/TSX/JSX-in-JS, syntax-error partial facts, empty/comment-only, binary/huge/unsupported (`skipped`), resolver (relative, index, `.js`->`.ts`, paths wildcard, exact and longest prefix, multi-target certainty, baseUrl, extends, nested tsconfig, jsconfig, workspaces fixture, pnpm, exports conditions, builtins, scoped externals, unresolved), Python (all import forms, relative levels, `__init__`, stdlib/third-party/internal, heuristic marking, TYPE_CHECKING, init-failure fallback with a mocked WASM failure), cycles (2-cycle, 3-cycle, self, type-only excluded, multiple SCCs, order independence, 10k chain), graph view (cap for many sizes, aggregation counts, expand, focus, query, layers, externals, determinism), compatibility (all old exports, three existing fixtures keep their edge counts and function counts).

## 5. Benchmarks (synthetic repo, seed 42, ~80% TS / 20% Python)

Machine: AMD Ryzen 7 8845HS (16 logical cores), 31.3 GB RAM, Windows 11, Node v22.18.0, run through `tsx`. Single thread, tree-sitter initialised. Peak RSS is `process.resourceUsage().maxRSS` of a fresh process per size; **about 190 MB of it is the baseline of tsx + the TypeScript library + WASM**, not the repository.

| Files | Parse | Resolve (index + edges) | Graph (cycles + metrics + externals) | Graph view (300 cap) | Peak RSS | Edges (internal pairs) | Cycles found / planted |
|---|---|---|---|---|---|---|---|
| 102 | 140 ms | 14 ms | 2 ms | 5 ms (102 nodes) | 203 MB | 417 (232) | 1 / 1 |
| 1,017 | 492 ms | 37 ms | 9 ms | 15 ms (295 nodes) | 226 MB | 4,266 (2,506) | 1 / 1 |
| 5,084 | 1,564 ms | 113 ms | 36 ms | 48 ms (300 nodes) | 245 MB | 21,327 (12,489) | 8 / 9 (two planted loops share a file and merge into one SCC) |

Timings vary between runs by tens of percent (the first runs were 177/664/2137 ms parse for 102/1,017/5,084 files). Parsing dominates (TypeScript `createSourceFile`, ~0.3 ms per file). These are synthetic files of about 20 to 40 lines; real files are larger, so expect proportionally more parse time. Not measured: very large single files, real-world repositories.

## 6. Limitations (honest)

- Calls are syntactic: `resolved` only means "the callee root is an import binding or a top-level symbol of the same file". Shadowing by local variables or parameters is not tracked. No call graph is claimed.
- Re-exports are recorded as edges (`export-from`) but barrels are not followed to the original definition (no symbol-level resolution).
- `package.json` `imports` (`#alias`) and tsconfig `references`/multiple tsconfig files per directory (`tsconfig.app.json`) are not interpreted (the former resolves as unresolved, the latter is ignored unless reached through `extends`).
- Package-style `extends` (`@tsconfig/...`) are ignored (outside the repo).
- Workspace glob support is a subset (`*`, `**`, negation); brace/extglob patterns are not supported.
- Python: namespace packages without `__init__.py` work only through the "top-level directory" roots (heuristic). `__all__`, conditional/try imports are treated like normal imports; dynamic `importlib.import_module` is not seen. Heuristic parser fallback does not understand strings/docstrings and finds calls roughly.
- Asset imports (css, json, images, ...) are skipped entirely (not edges, not unresolved).
- A TS file nested deeper than the TypeScript parser's own recursion limit is reported as `skipped: 'parse-failed'` (a 5,000-level nested array literal triggers that; tested not to throw).
- The graph view's cluster tree uses directories only; no semantic clustering.
- Live verification: all of this is deterministic and was verified here; nothing needed credentials.

## 7. Real test results

- `npx vitest run tests/analysis`: 7 files, **142 passed, 0 failed** (about 4 s).
- `npx vitest run` (whole suite, merged with the lead's foundation branch): 11 files, **207 passed, 0 failed** (65 pre-existing + 142 new).
- `npx tsc --noEmit`: clean. `npx eslint` on the owned paths: clean. `npx prettier --check` on the owned paths: clean.
- Not executed: nothing skipped; no live services involved.

## 8. Needs from the lead

- Call `await initCodeAnalysis()` in the pipeline before `buildStructure`; optionally pass `tsconfig*.json`/`package.json`/`pnpm-workspace.yaml` text (from `RepoSource.manifests` or `readText`) as the second argument of `buildStructure` (or use `analyzeFiles(..., { configFiles })` to get the full `CodeAnalysisResult` for persistence and `buildGraphView` for the API).
- No contract changes needed. Possible additions: a `decorators` field on `SymbolFact` (decorators are currently call facts), and a `GraphView` response schema in `server/contracts` once the API route exists.
