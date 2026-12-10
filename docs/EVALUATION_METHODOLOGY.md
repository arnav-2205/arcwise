# Evaluation methodology: the quality gate

Arcwise suggests cheaper alternatives (a smaller model, a shorter prompt). The quality gate replays real or synthetic
inputs through the current version (baseline) and the candidate and decides whether the candidate is **non-inferior**:
not meaningfully worse than the baseline. This document says exactly what is computed, what it assumes, and where it
is weak. Every number in the worked examples below is computed by the code in `server/engine/gate/` and is checked by
`tests/evaluation/methodology-examples.test.ts`, which fails if this document and the code disagree.

## 1. Vocabulary

| Word         | Meaning                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------- |
| estimated    | A saving computed from token counts and an assumed volume. Says nothing about quality.       |
| validated    | The statistics support non-inferiority within the margin that was declared before the run.   |
| inconclusive | Not enough evidence either way (sample too small, or the interval straddles the margin).      |
| failed       | The candidate is demonstrably worse than the margin allows.                                  |

Overlapping confidence intervals never mean "equivalent". Only a lower bound above `-delta` means non-inferior.

## 2. Hypotheses

For each test input `i`, both versions get a score on a 0..100 scale. `d_i = candidate_i - baseline_i`.
`delta > 0` is the non-inferiority margin in score points and **must be declared before the run**. `alpha` is the
one-sided significance level (default 0.025, which gives a 97.5% one-sided bound, identical to the ends of a
two-sided 95% interval).

- H0: mean(d) <= -delta (the candidate is meaningfully worse)
- H1: mean(d) > -delta (the candidate is non-inferior)

Decision rule (`evaluateNonInferiority` in `noninferiority.ts`):

- **failed** if the one-sided upper bound on mean(d) is below `-delta`.
- **inconclusive** if the share of inputs that failed or timed out exceeds 5% (dropping failures can hide a regression).
- **inconclusive** if `nUsable < minN` (see 3.1), with the reason "n=60 is below the minimum 183 needed ...".
- **validated** if the one-sided lower bound on mean(d) is above `-delta` (and the two checks above pass).
- otherwise **inconclusive**, with the bound and the margin in the reason.

## 3. Binary outcomes (agreement, accuracy, valid JSON)

When every per-input score of both versions is 0 or 100, the pairs fall in four cells: `a` both right, `b` baseline
right and candidate wrong, `c` candidate right and baseline wrong, `d` both wrong, `n = a+b+c+d`. The paired
difference of proportions is `D = (c - b) / n`. Only the discordant pairs (`b`, `c`) carry information about `D`.

### 3.1 Minimum sample size

With zero discordant pairs, the exact one-sided (1 - alpha) upper bound on the disagreement rate is
`1 - alpha^(1/n)`. Non-inferiority at margin `delta` is possible only if that is below `delta / 100`:

    n >= ln(alpha) / ln(1 - delta/100)        minN(delta=2, alpha=0.025) = 183

(`ln 0.025 / ln 0.98 = 182.6`, so 183. At n=183 the bound is 1.9956 points; at n=182 it is 2.0065.) Below `minN`
the decision can never be `validated`. The same `minN` is applied to continuous scores, because on a 0..100 scale
the zero-variance worst case (section 4) gives the same formula.

### 3.2 Two lower bounds, and which one is used

1. **Exact (conservative)**, valid for every n.
   - If `c = 0` (this includes "all agree"): `D >= -theta_b` and `b ~ Binomial(n, theta_b)`, so the bound is
     `-CP_upper(b; n, alpha)` (Clopper-Pearson). For `b = 0` it is exactly `-(1 - alpha^(1/n))`.
   - If `c > 0`: conditional on the `m = b + c` discordant pairs, `c ~ Binomial(m, pi)`, and `D = psi (2 pi - 1)`
     with `psi = theta_b + theta_c`. Using Clopper-Pearson bounds at level `alpha/2` each (Bonferroni) for `pi`
     (from `c` of `m`) and for `psi` (from `m` of `n`): `D >= -psi_U (1 - 2 pi_L)` if `pi_L < 1/2`, else
     `psi_L (2 pi_L - 1)`. The upper bound uses the same formulas with the roles of baseline and candidate swapped.
2. **Newcombe/Wilson paired** (Newcombe 1998, method 10), one-sided with `z = z_(1-alpha)`:
   `L = D - sqrt((p_c - l_c)^2 + (u_b - p_b)^2 - 2 phi (p_c - l_c)(u_b - p_b))`, where `(l, u)` are Wilson limits and
   `phi = (ad - bc) / sqrt((a+b)(c+d)(a+c)(b+d))` (0 if a margin is empty).

**Which is used:** the exact bound when there are fewer than 10 discordant pairs (`b + c < 10`), otherwise the Newcombe
bound. Both are always computed and returned in `details` (`exactLow`, `newcombeLow`, ...). Newcombe is
asymptotic and unreliable with a handful of discordant pairs; the exact bound is never anti-conservative but costs
power (see the limitations). The summary `method` says which one decided.

## 4. Continuous scores (extraction F1, assertion pass rate, structured field match, judge win-rate)

Per-input differences `d_i` in points. One-sided (1 - alpha) bounds on their mean (`continuousBounds`):

1. **Zero variance** (all `d_i` equal to `k`): a bootstrap or t interval collapses to a point, so it is not used.
   Because `|d_i| <= 100`, if a fraction `p` of inputs lost the full range we would have seen none of them with
   probability `(1-p)^n`; hence `p <= 1 - alpha^(1/n)` and `mean >= k - (k + 100) p`. Method: `bounded-range-exact`.
2. **n < 30**: Student t bound, `mean - t_(1-alpha, n-1) * sd / sqrt(n)`. Method: `t-paired-noninferiority`.
3. **Otherwise**: BCa bootstrap with `B = 4000` resamples and a fixed seed (mulberry32, default 42), so the same data
   and seed always give the same interval. `z0 = Phi^-1(share of resample means below the sample mean)`; the
   acceleration `a` comes from the jackknife; the adjusted level is `Phi(z0 + (z0 + z_q) / (1 - a (z0 + z_q)))`.
   **Degenerate resamples:** if there are fewer than 20 distinct resample means, the t bound is used; if `z0` or `a`
   is not finite, the percentile bootstrap is used. Method: `paired-bootstrap-bca` (or `-percentile`).

The t bound is always reported next to the bootstrap bound (`details.tLow`, `details.tHigh`) for comparison.

## 5. Repeats and non-determinism

Both versions are called with a pinned `temperature` (default 0, configurable) and, for OpenAI, a `seed`. Anthropic's
Messages API has no seed parameter. OpenAI reasoning models (`o*`, `gpt-5*`) reject a pinned temperature; it is
omitted for them and a warning is recorded. With `repeats = r`, each input is run `r` times per version, scores are
**averaged per input first**, and the analysis runs on those per-input averages (inputs, not calls, are the unit of
inference). Temperature, seed and repeats are returned in the result.

## 6. Choosing delta

`delta` is a product decision made before looking at results: how many score points of quality is the saving worth?

- For agreement or accuracy, 1 point means "1 in 100 requests changes outcome". 2 points needs 183 inputs with no
  discordant pairs; 1 point needs 368; 5 points needs 72.
- A margin is meaningless without the cost of a wrong answer in the product. Use a tighter margin where errors are
  expensive (moderation, billing) and a looser one for low-stakes text.
- Do not widen delta after seeing the data. If a run is inconclusive, collect more inputs rather than relaxing the margin.

## 7. Scoring and metric selection (`scoring.ts`)

The metric is chosen per task type, and recorded in `metric` with a plain-language description:

| Task                          | metric                  | Notes                                                                                   |
| ----------------------------- | ----------------------- | --------------------------------------------------------------------------------------- |
| Classification, no labels     | `agreement`             | Agreement with the baseline. It is **not accuracy**: a candidate that is right where the baseline was wrong counts as a disagreement. The summary and warnings say so. |
| Classification, all labelled  | `accuracy`              | Each version scored against the labels (binary).                                        |
| Structured JSON               | `structured-field-match`| Candidate must parse and match the baseline field by field. Inputs whose baseline is invalid JSON are excluded. |
| Extraction                    | `extraction-f1`         | Token F1 against labels, otherwise against the baseline.                                |
| User assertions               | `assertion-pass-rate`   | Share of assertions satisfied, per version.                                             |
| Free text with a judge        | `judge-winrate`         | Each pair judged twice with positions swapped; win 100, tie 50, loss 0. Reports consistency, tie rate, and a position-bias warning. |
| Free text without a judge     | `word-overlap`          | Warned as not a measure of quality.                                                     |

Embedding similarity exists as a pure helper (`cosineScore`) and is off by default: no provider call is made.

## 8. Replay, ledger and inputs

- `runEvaluation` (`evaluate.ts`): concurrency limit, per-request timeout, retries with exponential backoff
  (4xx other than 408/429 are never retried; 408, 429, 5xx, timeouts and network errors are), latency, tokens and cost
  per call (prices from the pricing registry), minimum of 50 inputs, cost-ceiling confirmation, abort via `AbortSignal`.
  Failed and timed-out calls are counted and affect the decision. Only scores, latency and cost are kept per sample, plus
  up to 5 redacted, truncated (400 characters) example pairs.
- Ledger (`ledger.ts`, audit C-2): the per-call saving is **measured** (average cost per call of the baseline minus the
  candidate, from tokens seen in the replay). The monthly figure is `perCallSaving x assumedMonthlyCalls` and carries the
  volume's source (`default`, `user` or `usage`). It is "if the volume holds", never "verified".
- Inputs (`inputs.ts`): duplicates (case and whitespace insensitive), too-short and too-long inputs are dropped, and a
  diversity check flags datasets whose inputs share their opening words. Synthetic inputs are generated by a model, are
  always labelled `synthetic`, and carry a warning that they come from a model of the same family as the one being compared
  and may be easier than production traffic.

## 9. Limitations (read these)

- The test is about the inputs tested. If they are not representative of production traffic, the result is not either.
  Synthetic inputs are weaker evidence than real ones.
- The exact conditional bound is deliberately conservative (Bonferroni over two nuisance parameters), so a truly
  identical candidate with a few discordant pairs validates only in a minority of runs at n=400, margin 2 (measured 0.37 in
  `tests/evaluation`). Perfect agreement validates at `minN`. More inputs recover power.
- With labels absent, agreement measures similarity to the baseline, not correctness.
- The bootstrap can under-cover for very sparse, heavily skewed continuous differences; the t bound is reported for comparison.
- The false-validation rate at a true degradation equal to the margin is checked by a seeded Monte-Carlo (2000 runs per
  scenario, n=300) and stays at or below alpha plus a tolerance of 0.012, for the exact and the Newcombe paths. That is a
  simulation, not a proof, and covers binary outcomes only.
- Dropping failed calls could bias the comparison, so a failure rate above 5% blocks validation.
- Judge models have their own biases and can favour their own family; treat their win-rate as indicative.
- Several recommendations tested on the same inputs involve multiple comparisons; no correction is applied.
- A pinned temperature of 0 does not make providers fully deterministic.

## 10. Worked examples

All numbers are in score points, one-sided 97.5% bounds, computed by the code and checked by tests.

### Example 1: perfect agreement is weak evidence at small n (the original flaw)

Zero discordant pairs. The exact upper bound on the true disagreement rate:

- n=50: 7.11
- n=100: 3.62
- n=200: 1.83
- n=500: 0.74

For a 2-point margin, minN = 183. The old percentile bootstrap returned the interval [0, 0] for 50 perfect agreements and
passed the gate; the new gate returns: n=50 is below the minimum 183 needed to demonstrate a 2-point margin at alpha=0.025.

### Example 2: sparse discordant pairs

n=300: 295 both right, 4 baseline-only right, 1 candidate-only right, margin 3. Fewer than 10 discordant pairs, so the
exact bound is used. The mean difference -1.00. The exact lower bound -4.18, the exact upper bound 2.22. The Newcombe lower
bound -3.06 is computed but not used, and the exact lower bound is below -3, so the decision is inconclusive.

### Example 3: many discordant pairs

n=400: 350 both right, 25 baseline-only right, 15 candidate-only right, 10 both wrong, margin 6. 40 discordant pairs, so Newcombe
is used. The Newcombe lower bound -5.73 is above -6, the exact lower bound -8.04 would not have been. The upper bound 0.63
is above the margin, so it is not "failed". minN = 60 and n=400, so the decision is validated.

### Example 4: a continuous score

200 per-input differences from a seeded generator (seed 7): 70% unchanged, 15% losses of 10 to 40 points, 15% gains of 5 to
25 points. The mean -2.40. The BCa lower bound -4.33, the BCa upper bound -0.61, and the t lower bound -4.31 for
comparison. With margin 5, the lower bound is above -5 and the decision is validated. With margin 3, the lower bound is
below -3 and the upper bound -0.61 is above -3, so the decision is inconclusive.

### Example 5: zero variance

200 differences, all exactly 0. A bootstrap would give [0, 0]. The bounded-range lower bound -1.83 is used instead, which is
the same as the binary exact bound at n=200.
