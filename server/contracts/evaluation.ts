/**
 * CONTRACT: result of a statistical quality evaluation (baseline vs candidate). Produced by server/engine/gate,
 * stored in evaluation_experiments, shown by the frontend. Lead-owned.
 *
 * Vocabulary (never blur these in code, API or UI):
 *   estimated   : a saving computed from token counts and assumed volume. Not evidence of anything about quality.
 *   validated   : the experiment's statistics support NON-INFERIORITY within the pre-declared margin.
 *   inconclusive: not enough evidence either way (interval straddles the margin, or sample too small).
 *   failed      : the candidate is shown to be worse than the margin allows.
 */
export type EvaluationDecision = 'validated' | 'inconclusive' | 'failed';

export type EvaluationMethod =
  | 'exact-binomial-noninferiority' // paired binary outcomes (agreement, valid-JSON, ...), exact one-sided bound
  | 'wilson-paired-noninferiority' // Newcombe/Wilson paired bound, used when there are enough discordant pairs
  | 'paired-bootstrap-percentile' // continuous per-sample score differences
  | 'paired-bootstrap-bca' // continuous, bias-corrected and accelerated, seeded
  | 't-paired-noninferiority' // small continuous samples (n < 30)
  | 'bounded-range-exact'; // continuous scores with zero observed variance

export interface EvaluationSummary {
  decision: EvaluationDecision;
  /** Human-readable, specific reason ("n=60 is below the minimum 183 needed to demonstrate a 2-point margin"). */
  reason: string;
  metric: string; // e.g. 'agreement', 'structured-validity', 'extraction-f1', 'judge-winrate'
  method: EvaluationMethod;
  /** Samples submitted / samples that produced a usable paired score. */
  nSubmitted: number;
  nUsable: number;
  /** Minimum n for the method to be able to demonstrate non-inferiority at this margin and alpha. */
  minN: number;
  /** candidate - baseline mean score on a 0..100 scale. */
  meanDiff: number;
  /** One-sided (1 - alpha) lower confidence bound on candidate - baseline, and a two-sided upper bound for reporting. */
  ciLow: number;
  ciHigh: number;
  /** Non-inferiority margin in score points: candidate may be at most this much worse. Declared BEFORE the run. */
  deltaMargin: number;
  /** One-sided significance level (default 0.025, i.e. a 97.5% one-sided bound). */
  alpha: number;
  seed: number;
  baselineMean: number;
  candidateMean: number;
  /** Operational measurements (measured, not estimated). */
  latencyMs: { baselineP50: number; baselineP95: number; candidateP50: number; candidateP95: number };
  costUsd: { baselinePerCall: number; candidatePerCall: number; evaluationTotal: number };
  inputsSource: 'uploaded' | 'synthetic';
  /** Reproducibility and quality-of-evidence fields (all recorded by runEvaluation). */
  metricDescription?: string;
  temperature?: number;
  repeats?: number;
  /** Share of inputs excluded because a provider call failed or timed out (affects the decision above 5%). */
  errorRate?: number;
  warnings?: string[];
}
