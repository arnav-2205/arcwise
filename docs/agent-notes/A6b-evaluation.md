# A6b-evaluation: notes for documentation

Lane: `server/engine/gate/**`, `tests/evaluation/**`, `docs/EVALUATION_METHODOLOGY.md`. Methodology details and formulas are
in `docs/EVALUATION_METHODOLOGY.md` (all worked-example numbers are asserted by tests).

## Files

| File | Responsibility |
| --- | --- |
| `gate/noninferiority.ts` (new) | Special functions (normal/t quantiles, Clopper-Pearson), `minimumSampleSize`, binary exact and Newcombe bounds, `continuousBounds` (BCa, t, bounded-range), `evaluateNonInferiority` (decision rule), `averageRepeats`. |
| `gate/scoring.ts` | Old `*Diff` scorers kept. New: `selectMetric`, `classificationPair`, `structuredPair`, `extractionPair`, `assertionPair`, `judgePair`, `judgeStats`, `cosineScore`. |
| `gate/evaluate.ts` (new) | `runEvaluation` (new replay returning `{summary, rows, examples}`), `toLegacyReport`. |
| `gate/replay.ts` | Legacy `runReplay` kept (old bootstrap gate, deprecated). New: `ProviderError`, `isRetryable`, `callWithRetry`, `supportsTemperature`; `httpCaller` now pins temperature/seed and is single-attempt (retries live in `callWithRetry`); `ModelRequest` has `temperature`, `seed`, `signal`; `CallResult.latencyMs?`. `syntheticInputs` now dedupes via `cleanInputs`. |
| `gate/inputs.ts` (new) | `cleanInputs` (dedupe, length bounds, diversity), `SYNTHETIC_WARNING`. |
| `gate/ledger.ts` (new) | `ledgerEntryFrom(summary, site)`. |
| `gate/stats.ts`, `gate/crypto.ts` | Unchanged (`bootstrapMeanCI`/`gateDecision` are the flawed old API, left for the legacy path; mark deprecated). |

## Public API

```ts
import { runEvaluation, toLegacyReport } from './engine/gate/evaluate';
const run = await runEvaluation({ site, rec, inputs, inputsSource: 'uploaded', caller: httpCaller('openai', key),
  deltaMargin: 2, alpha: 0.025, seed: 42, temperature: 0, repeats: 1, signal, confirmedCostUsd });
run.summary.decision;        // 'validated' | 'inconclusive' | 'failed'
run.summary.reason;          // "n=60 is below the minimum 183 needed to demonstrate a 2-point margin at alpha=0.025."
run.rows;                    // per-sample numbers only (scores, latency, cost, tokens); no text
run.examples;                // <= 5 redacted, 400-char pairs
const draft = ledgerEntryFrom(run.summary, site); // { perCallSavingUsd, assumedMonthlyCalls, volumeSource, monthlyIfVolumeHolds, qualityValidated }
const legacy = toLegacyReport(run, site, rec);    // old ValidationReport; passed === (decision === 'validated')
```

The new function is named `runEvaluation` (not `runReplay`) so the old `runReplay` that `routes.ts` and `units.test.ts` import
keeps working unchanged. The lead can switch the route to `runEvaluation` + `toLegacyReport` and later rename.

## Key decisions

- Binary data: exact bound when fewer than 10 discordant pairs, Newcombe otherwise; both returned in `details`.
- Exact bound: `c = 0` uses `-CP_upper(b; n, alpha)` (all-agree is exactly `-(1 - alpha^(1/n))`); `c > 0` uses a conditional
  Clopper-Pearson construction with Bonferroni, which is conservative (costs power).
- Continuous: zero variance uses the bounded-range exact bound (never a collapsed interval); n < 30 uses t; otherwise BCa with
  degenerate-resample fallbacks.
- `validated` requires bound above `-delta`, `nUsable >= minN`, and error rate <= 5% (`maxErrorRate`). `failed` is checked first.
- **minN for delta=2, alpha=0.025 is 183, not 184**: `ln(0.025)/ln(0.98) = 182.6`. At n=183 the exact bound is 1.9956 < 2;
  at 182 it is 2.0065. Tests assert 183 and 182.
- Unlabeled classification is `agreement` (baseline score fixed at 100). Judge: baseline fixed at 50, candidate = 50 + diff/2.
- Cost ceiling: the run is refused if the new estimate exceeds 1.1x `confirmedCostUsd`; the run stops launching calls once
  spend exceeds 1.5x of it (the remaining inputs count as failures).
- Latency: `latencyMs` from the transport wins, otherwise `now()` around the call.

## Tests and results

```
npx vitest run tests/evaluation     -> 5 files, 79 tests passed
npx vitest run                      -> 9 files, 144 tests passed (existing suite plus foundation tests unchanged)
npx tsc --noEmit                    -> no errors
npx eslint server/engine/gate tests/evaluation   -> clean
npx prettier --check server/engine/gate tests/evaluation docs/EVALUATION_METHODOLOGY.md -> clean
```

Monte-Carlo (2000 seeded runs, n=300, true D = -2 points): false-validation rate <= 0.037 asserted for three discordance
levels. Power check: identical candidate with ~4 discordant pairs of 400 validates in 37% of runs (measured), asserted to lie in (0.2, 0.7).

## Limitations

See section 9 of the methodology. Main ones: conservative exact bound loses power; the simulation covers binary outcomes
only; Newcombe is asymptotic; synthetic inputs are weaker evidence; no multiple-comparison correction; embedding similarity is
only a helper with no provider wiring; judge flow uses `completeJson`, which retries once and returns null (such inputs count as failures).
No live provider or judge call was made anywhere; `httpCaller` was exercised only with a fake `fetch`.

## Blockers

None. No package was missing.

## Contract change requests (lead-owned files)

- `EvaluationMethod` in `server/contracts/evaluation.ts` lacks the labels `paired-bootstrap-bca`, `t-paired-noninferiority`
  and `bounded-range-exact`. `EvaluationResult.method` uses a local wider type (`GateMethod`); add these three to the contract so
  the result is assignable to `EvaluationSummary`.
- The contract has no fields for `temperature`, `repeats`, `warnings`, `errorRate`, `metricDescription`, `details`; they exist on
  `EvaluationResult` (a superset) and need columns/JSON if they are to be stored.
- Routes should treat `decision === 'validated'` (not the old `passed`) as the only "proven" state.
