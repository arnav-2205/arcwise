# A7-frontend: large graphs, honest labels, findings, states, accessibility

Audit items addressed: **R-8** (client side: the map no longer draws every file), **C-2/C-3** (UI wording for estimated vs validated money, volume basis, unverified prices), **C-7** (stage failures shown with Retry), **C-9** (landing wording), **H-3** (unused `HeroGraph.tsx` and `ThemeSwitch.tsx` removed; `HeroGraph` held hard-coded demo data).
Builds against today's API: `analysis.graph` is the full graph, `lib/types.ts` and `lib/client.ts` are unchanged.

## 1. What was built

| File | Responsibility |
|---|---|
| `components/graph/cluster.ts` | Directory clustering with a node cap (default 300), greedy refinement like `server/engine/analysis/graphView.ts`; "loose files" group (`dir:<path>/*`) for folders with more direct files than half the cap; forced expansion with a hard cap (2x) and an explicit `refused` list; edge folding (weight, worst certainty, cycle, type-only), edge cap 3000 keeping cycle edges first |
| `components/graph/cycles.ts` | Iterative Tarjan SCC over runtime (non type-only) edges; server `GraphNode.inCycle` wins when present, client result used for older analyses; cycle edge = both ends in the same SCC |
| `components/graph/query.ts` | Layer/language/only-cycles filters, facet counts, ranked file search (exact name > prefix > substring > path segment > path > all words), keyboard index helper |
| `components/graph/view.ts` | `buildMapView` (filters -> clusters -> styled nodes -> folded edges) and `bannerText` (never silent about clustering, filtering or dropped edges) |
| `components/graph/colors.ts` | Map colours for cycles/uncertain edges, WCAG contrast helpers |
| `components/graph/GraphControls.tsx` | Map overlay: "Find a file" combobox (ARIA combobox/listbox, arrow keys, Enter, Escape), filter panel, banner, opened-folders chips with close |
| `components/Graph2D.tsx` | Draws clusters as rounded squares with a file count, heuristic/unresolved edges dashed, cycle edges and cycle rings in `#F0A472`, edge width by folded weight; camera easing off under `prefers-reduced-motion` |
| `components/labels.ts` | One vocabulary: estimated / measured / validated / inconclusive / failed / testing; `recMoney`, `volumeBasisText`, `siteCostEvidence`, `priceUnverified`, `validationOutcome`, `experimentsOf` (all tolerate absent fields) |
| `components/findings.ts` | Finding filter (severity, kind, source, text over title/file/category/rule/ruleId/CWE/remediation) and sort (severity, confidence, category, rule, file); CWE links |
| `components/history.ts` | Status labels incl. `cancelled` and unknown future values (no crash), history filter by text and status, sample detection |
| `components/net.ts` | `request()` keeps the HTTP status (`HttpError`), `isUnsupported()` for 404/405/501 on new endpoints. `lib/client.ts` `api` untouched |
| `components/workspace/*`, `components/Report.tsx`, `components/RecentAnalyses.tsx`, `components/Landing.tsx`, `components/ui.tsx`, `components/theme.ts`, `app/layout.tsx`, `app/globals.css` | Wiring, labels, states, a11y (below) |
| `tests/ui/graph.test.ts`, `tests/ui/labels.test.ts` | 41 unit tests |

## 2. Behaviour

- **Map.** Above 300 (filtered) files the map shows folders; click a folder to open it; "Find a file" reveals a file by opening its folders (only when the map is clustered). Banner text, for example: "Showing 212 of 1,200 files individually; 988 grouped into 88 folders (clustered)." Filtering adds "N of M files match the filters." Expansion that would exceed 600 items is refused with a visible message. Legend gains "folder", "import cycle" and "heuristic or unresolved link" when they occur. Highlights and selection map from files to the folder that holds them. Layout stays in refs/typed arrays; no per-frame React state.
- **Labels.** `QUALITY_LABEL`: Validated / Testing / Estimate only / Failed / Inconclusive (data keys unchanged). Money lines say "estimated, not yet validated", or for validated money "per month, measured per call, at 10,000 calls/month (assumed)" (volume basis from `callsSource`, experiment entries, or "not recorded"). Headline shows validated and estimated side by side, never summed. "Verified"/"Proven" text removed everywhere (grep: no matches outside data keys). Unverified price badge when `priceStatus`/`pricing.verification === 'unverified'` or the server flag "Price unverified" exists. `Recommendation.explanation` rendered (problem, proposal, assumptions with basis, risk, confidence, evaluation requirement). Validation report verdict uses `decision` when present (validated / inconclusive / failed), else `passed`.
- **Findings.** ruleId, kind (Confirmed/Potential), confidence, CWE (linked), remediation; text search box, kind filter, sort by rule and file.
- **States.** Workspace: 404/403 -> "No analysis with that id"; other errors -> error with Try again; history rail: loading skeleton, error with Retry, empty, filter (text + status) when >5; config failure -> "Settings not loaded. Retry" and USD at rate 1 (the old hard-coded INR 83.5 rate from 2025-10-01 is gone). Progress page: stage list with per-stage status (screen-reader text too), aria-live summary, Cancel (POST `/api/analyses/:id/cancel`; 404/405 -> "This server cannot cancel analyses yet."), Retry for failed or cancelled analyses; a "steps failed, results incomplete" strip with Retry when a stage failed in a finished analysis. Home list: error with Try again, search + status filter, Sample pill. Report page: 404 vs other error with Try again.
- **Accessibility.** `<main>` landmarks on workspace and its state pages; labelled inputs/selects; combobox semantics; aria-live for progress, result counts, banners; `role=alert` errors; dialogs move focus in, trap Tab, restore focus, Escape closes; drawer closes on Escape; existing focus ring kept; reduced motion respected in the canvas camera. New colours: cycle `#F0A472` on map bg `#363931` 5.8:1, uncertain `#B9BFAD` > 3:1, banner text `#E9ECE3`/`#B9BFAD`/`#EBC877` on `#2E312B` >= 4.5:1 (all asserted in tests).
- **No mock data.** Removed `HeroGraph.tsx` (illustrative demo graph, unused) and `ThemeSwitch.tsx` (unused). Sample (fixture) analyses carry a "Sample" pill in the header, rail, home list and progress page. Landing screenshots were already captioned "Sample analysis".

## 3. Verification (real results, this machine)

- `npx vitest run tests/ui`: 2 files, **41 passed, 0 failed**.
- `npx tsc --noEmit`: only the 2 allowed pre-existing errors (TS2717, TS2741 in `server/authn/middleware.ts`).
- `npx eslint components app tests/ui`: exit 0. `npx prettier --check components app tests/ui`: clean.
- `npx next build`: "Compiled successfully"; the type-check step then stops on the same pre-existing `server/authn/middleware.ts` TS2717 error (not frontend code), so no production bundle was emitted.
- Visual (dev server from this worktree, port 3418, local guest login, sample `helpdesk`, 18 files): saw Sample + Ready pills, Estimated pills and "10,000 calls/month (assumed)", "0 validated saving" next to the estimated range, honest map legend, filter panel with real facets (AI calls filter -> 6 nodes and banner "6 of 18 files match the filters."), Find a file results with keyboard highlight and Enter opening the drawer, findings with ruleId / Potential / CWE, recommendation drawer with explanation and assumption bases, "No analysis with that id" for a bad id, home list search box. Found and fixed during this check: legend overlapping the find box on narrow maps; "Opened" chips appearing on an unclustered map.
- **Not verified visually:** clustering, folder expansion, refused-expansion message, cycle/dashed edge drawing (the bundled samples have < 300 files, no cycles and no heuristic edges; covered by unit tests only); the Cancel button during a live run (samples finish in seconds; the endpoint returns 404 on this server today, which the UI treats as unsupported); dark/light theme switching; screen-reader output.

## 4. Remaining issues

- A 404 from `/cancel` is read as "not supported"; once the endpoint exists, a 404 meaning "analysis gone" would show the same message.
- Retry creates a new analysis (POST `/analyses` with the same repo/branch or fixture); there is no retry-in-place endpoint.
- The force layout is still O(n^2) per tick; the cap keeps n <= 600 (300 normally).
- `public/landing-pages/*.html` marketing copy still says "proven" in places (C-9); not edited here.
- Graph cycle detection on the client uses `a.graph.edges`, which the server deduplicates per pair; edge `typeOnly` is honoured.

## 5. Needed from the lead

1. **Validated savings on the analysis**: expose experiment results as `Analysis.validatedSavings?: ValidatedSaving[]` (shape from `lib/savings.ts`). The UI already reads `validatedSavings` (or `experiments`) when present.
2. **Price verification per call site**: `CallSite.priceStatus?: 'verified' | 'unverified' | 'unknown'` (from `costmodel.ts`). Today the UI falls back to the "Price unverified" flag.
3. **Validation decision**: `ValidationReport.decision?: 'validated' | 'inconclusive' | 'failed'` and the volume basis used for `monthlySaving` (`callsSource`), also in the public `/reports/:vid` payload.
4. **Status values**: add `'cancelled'` to `AnalysisSummary['status']` (UI already handles it and any unknown value).
5. **Cancel/retry**: `POST /api/analyses/:id/cancel` (UI calls it) and optionally `POST /api/analyses/:id/retry`.
6. **Graph view API (R-8 server side)**: when `buildGraphView` is exposed, the UI can switch `buildMapView` input to it; types needed in `lib/types.ts` (`GraphView` with `counts`, `truncated`, cluster ids `dir:<path>`). Same id scheme is already used client-side.
7. **Pagination**: `GET /analyses` returns everything; the history filter is client-side.
