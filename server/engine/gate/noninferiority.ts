/**
 * Non-inferiority analysis for the quality gate.
 *
 * Setting. For every test input i we have a score for the baseline and for the candidate on a 0..100 scale.
 * d_i = candidate_i - baseline_i. delta > 0 is the margin (declared BEFORE the run), alpha the one-sided level.
 *   H0: mean(d) <= -delta   (candidate is meaningfully worse)
 *   H1: mean(d) >  -delta   (candidate is non-inferior)
 * We reject H0 ("validated") iff the one-sided (1 - alpha) lower confidence bound on mean(d) is > -delta,
 * AND the sample is at least `minN`, AND the replay's error rate is acceptable.
 * We declare "failed" iff the one-sided (1 - alpha) UPPER bound on mean(d) is < -delta.
 * Everything else is "inconclusive". Overlapping intervals alone never mean "equivalent".
 *
 * Binary outcomes (every per-input score is 0 or 100 for both arms): with a = both right, b = baseline right and
 * candidate wrong, c = candidate right and baseline wrong, d0 = both wrong, n = a+b+c+d0, the paired difference of
 * proportions is D = (c - b) / n. Two lower bounds are computed:
 *   - Exact: see exactLowerBound. Valid for every n (conservative, Clopper-Pearson based).
 *   - Newcombe/Wilson paired (method 10, Newcombe 1998), one-sided with z = z_{1-alpha}. Asymptotic and only
 *     trusted when there are enough discordant pairs (b + c >= WILSON_MIN_DISCORDANT); with fewer it can be
 *     anti-conservative (its coverage is not guaranteed for sparse cells), so the exact bound is used.
 *
 * Continuous scores: see continuousBounds (BCa bootstrap, t bound, bounded-range exact fallback).
 */
import { mulberry32 } from './stats';

export const DEFAULT_ALPHA = 0.025;
export const DEFAULT_SEED = 42;
/** Below this many discordant pairs the asymptotic Newcombe interval is not trusted. */
export const WILSON_MIN_DISCORDANT = 10;
/** Below this many pairs the bootstrap is replaced by the t bound. */
export const BOOTSTRAP_MIN_N = 30;
/** Replays with a higher share of failed/timed-out pairs cannot be validated (dropping failures can hide a regression). */
export const DEFAULT_MAX_ERROR_RATE = 0.05;
/** Scores live on 0..100, so a single per-sample difference lies in [-100, 100]. */
const SCORE_RANGE = 100;

export type GateMethod =
  | 'exact-binomial-noninferiority'
  | 'wilson-paired-noninferiority'
  | 'paired-bootstrap-bca'
  | 'paired-bootstrap-percentile'
  | 't-paired-noninferiority'
  | 'bounded-range-exact';

export type GateDecision = 'validated' | 'inconclusive' | 'failed';

/* ------------------------------------------------------------------ special functions */

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** ln Gamma(x) (Lanczos approximation, g=7). */
export function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const xx = x - 1;
  let a = 0.99999999999980993;
  const t = xx + 7.5;
  for (let i = 0; i < LANCZOS.length; i++) a += LANCZOS[i] / (xx + i + 1);
  return 0.5 * Math.log(2 * Math.PI) + (xx + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Standard normal CDF. */
export function normalCdf(z: number): number {
  // erfc via Numerical Recipes erfcc (fractional error < 1.2e-7), then refined below by callers that need it.
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * x);
  const erfc =
    t *
    Math.exp(
      -x * x -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  const p = 0.5 * erfc;
  return z >= 0 ? 1 - p : p;
}

/** Standard normal quantile (Acklam's rational approximation + one Halley step). */
export function normalQuantile(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  let x: number;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - lo) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  return x;
}

/** Regularised incomplete beta I_x(a, b) (continued fraction, Numerical Recipes). */
function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbeta = logGamma(a + b) - logGamma(a) - logGamma(b);
  const front = Math.exp(lbeta + a * Math.log(x) + b * Math.log(1 - x));
  const cf = (xx: number, aa: number, bb: number): number => {
    let c = 1;
    let d = 1 - ((aa + bb) * xx) / (aa + 1);
    if (Math.abs(d) < 1e-30) d = 1e-30;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 300; m++) {
      const m2 = 2 * m;
      let aaa = (m * (bb - m) * xx) / ((aa + m2 - 1) * (aa + m2));
      d = 1 + aaa * d;
      if (Math.abs(d) < 1e-30) d = 1e-30;
      c = 1 + aaa / c;
      if (Math.abs(c) < 1e-30) c = 1e-30;
      d = 1 / d;
      h *= d * c;
      aaa = (-(aa + m) * (aa + bb + m) * xx) / ((aa + m2) * (aa + m2 + 1));
      d = 1 + aaa * d;
      if (Math.abs(d) < 1e-30) d = 1e-30;
      c = 1 + aaa / c;
      if (Math.abs(c) < 1e-30) c = 1e-30;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 1e-12) break;
    }
    return h;
  };
  return x < (a + 1) / (a + b + 2) ? (front * cf(x, a, b)) / a : 1 - (front * cf(1 - x, b, a)) / b;
}

/** Student t CDF. */
export function tCdf(t: number, df: number): number {
  const x = df / (df + t * t);
  const tail = 0.5 * incompleteBeta(x, df / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

/** Student t quantile (bisection on the exact CDF). */
export function tQuantile(p: number, df: number): number {
  if (p === 0.5) return 0;
  let lo = -1e4;
  let hi = 1e4;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Binomial P(X <= k) for X ~ Bin(n, p). */
function binomCdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  const lp = Math.log(p);
  const lq = Math.log(1 - p);
  const lgn = logGamma(n + 1);
  let s = 0;
  for (let i = 0; i <= k; i++) s += Math.exp(lgn - logGamma(i + 1) - logGamma(n - i + 1) + i * lp + (n - i) * lq);
  return Math.min(1, s);
}

/** Clopper-Pearson one-sided upper bound U with P(X <= x; U) = alpha. x=0 gives 1 - alpha^(1/n). */
export function clopperPearsonUpper(x: number, n: number, alpha: number): number {
  if (n <= 0) return 1;
  if (x >= n) return 1;
  if (x === 0) return 1 - Math.pow(alpha, 1 / n);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (binomCdf(x, n, mid) > alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Clopper-Pearson one-sided lower bound L with P(X >= x; L) = alpha. */
export function clopperPearsonLower(x: number, n: number, alpha: number): number {
  if (n <= 0 || x <= 0) return 0;
  if (x >= n) return Math.pow(alpha, 1 / n);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    // P(X >= x; mid) = 1 - cdf(x-1; mid) is increasing in mid.
    if (1 - binomCdf(x - 1, n, mid) < alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/* ------------------------------------------------------------------ sample size */

/**
 * Smallest n for which non-inferiority CAN be demonstrated with ZERO discordant pairs:
 * the exact bound on the disagreement rate is 1 - alpha^(1/n); we need it < delta/100, i.e.
 * n >= ln(alpha) / ln(1 - delta/100). delta is in score points (0..100).
 * On the 0..100 score scale the same n is the floor for any bounded score (see continuousBounds).
 */
export function minimumSampleSize(deltaMargin: number, alpha = DEFAULT_ALPHA): number {
  if (!(deltaMargin > 0) || deltaMargin >= 100) throw new Error('The margin must be between 0 and 100 score points.');
  if (!(alpha > 0 && alpha < 1)) throw new Error('alpha must be in (0, 1).');
  const raw = Math.log(alpha) / Math.log(1 - deltaMargin / 100);
  // Guard against floating point landing exactly on an integer.
  return Math.ceil(raw - 1e-9);
}

/** Exact one-sided (1-alpha) upper bound on the true disagreement rate when 0 of n pairs disagree: 1 - alpha^(1/n). */
export function exactDisagreementUpperBound(n: number, alpha = DEFAULT_ALPHA): number {
  return 1 - Math.pow(alpha, 1 / n);
}

/* ------------------------------------------------------------------ binary outcomes */

export interface BinaryCounts {
  n: number;
  /** both right */ a: number;
  /** baseline right, candidate wrong */ b: number;
  /** candidate right, baseline wrong */ c: number;
  /** both wrong */ d: number;
}

export function countBinary(pairs: { baseline: boolean; candidate: boolean }[]): BinaryCounts {
  const k: BinaryCounts = { n: pairs.length, a: 0, b: 0, c: 0, d: 0 };
  for (const p of pairs) {
    if (p.baseline && p.candidate) k.a++;
    else if (p.baseline) k.b++;
    else if (p.candidate) k.c++;
    else k.d++;
  }
  return k;
}

/**
 * Exact (conservative) one-sided (1-alpha) lower bound on D = theta_c - theta_b, as a proportion.
 *  - c = 0 (includes "all agree"): D >= -theta_b, and b ~ Bin(n, theta_b), so D >= -CP_upper(b; n, alpha).
 *    For b = 0 this is exactly -(1 - alpha^(1/n)).
 *  - c > 0: conditional on the m = b + c discordant pairs, c ~ Bin(m, pi) with pi = theta_c / psi, psi = theta_b + theta_c.
 *    D = psi (2 pi - 1). With Bonferroni (alpha/2 each) we take pi_L = CP_lower(c; m), psi_U / psi_L = CP bounds on
 *    m ~ Bin(n, psi); D >= -psi_U (1 - 2 pi_L) if pi_L < 1/2, else psi_L (2 pi_L - 1).
 * Valid for every n; deliberately conservative (never narrower than the truth).
 */
export function exactLowerBound(k: BinaryCounts, alpha = DEFAULT_ALPHA): number {
  const { n, b, c } = k;
  if (n <= 0) return -1;
  if (c === 0) return -clopperPearsonUpper(b, n, alpha);
  const m = b + c;
  const half = alpha / 2;
  const piL = clopperPearsonLower(c, m, half);
  if (piL < 0.5) return -clopperPearsonUpper(m, n, half) * (1 - 2 * piL);
  return clopperPearsonLower(m, n, half) * (2 * piL - 1);
}

/** Exact one-sided upper bound on D, by symmetry (swap the roles of baseline and candidate). */
export function exactUpperBound(k: BinaryCounts, alpha = DEFAULT_ALPHA): number {
  return -exactLowerBound({ ...k, b: k.c, c: k.b }, alpha);
}

function wilson(x: number, n: number, z: number): [number, number] {
  const p = x / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/**
 * Newcombe (1998, method 10) paired-proportions bound, one-sided: z = z_{1-alpha}.
 * Returns [lower, upper] bounds on D = p_candidate - p_baseline, each valid one-sided at level alpha.
 * phi is the correlation correction (ad - bc)/sqrt((a+b)(c+d)(a+c)(b+d)), 0 when a margin is empty.
 */
export function newcombeBounds(k: BinaryCounts, alpha = DEFAULT_ALPHA): [number, number] {
  const { n, a, b, c, d } = k;
  const z = normalQuantile(1 - alpha);
  const pb = (a + b) / n;
  const pc = (a + c) / n;
  const [lb, ub] = wilson(a + b, n, z);
  const [lc, uc] = wilson(a + c, n, z);
  const denom = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
  const phi = denom > 0 ? (a * d - b * c) / denom : 0;
  const diff = pc - pb;
  const lowTerm = Math.sqrt(Math.max(0, (pc - lc) ** 2 + (ub - pb) ** 2 - 2 * phi * (pc - lc) * (ub - pb)));
  const upTerm = Math.sqrt(Math.max(0, (uc - pc) ** 2 + (pb - lb) ** 2 - 2 * phi * (uc - pc) * (pb - lb)));
  return [diff - lowTerm, diff + upTerm];
}

export interface BinaryBounds {
  /** D in score points (x100). */
  diff: number;
  exactLow: number;
  exactHigh: number;
  newcombeLow: number;
  newcombeHigh: number;
  used: 'exact-binomial-noninferiority' | 'wilson-paired-noninferiority';
  low: number;
  high: number;
}

/** Both bounds in score points; `used` is the exact bound unless there are >= WILSON_MIN_DISCORDANT discordant pairs. */
export function binaryBounds(k: BinaryCounts, alpha = DEFAULT_ALPHA): BinaryBounds {
  const eL = exactLowerBound(k, alpha) * 100;
  const eH = exactUpperBound(k, alpha) * 100;
  const [nL, nH] = k.n > 0 ? newcombeBounds(k, alpha) : [-1, 1];
  const useWilson = k.b + k.c >= WILSON_MIN_DISCORDANT;
  return {
    diff: ((k.c - k.b) / k.n) * 100,
    exactLow: eL,
    exactHigh: eH,
    newcombeLow: nL * 100,
    newcombeHigh: nH * 100,
    used: useWilson ? 'wilson-paired-noninferiority' : 'exact-binomial-noninferiority',
    low: useWilson ? nL * 100 : eL,
    high: useWilson ? nH * 100 : eH,
  };
}

/* ------------------------------------------------------------------ continuous scores */

export interface ContinuousBounds {
  mean: number;
  sd: number;
  /** t-based one-sided bounds (always computed when n >= 2, for comparison). */
  tLow: number;
  tHigh: number;
  /** Bootstrap bounds when computed, otherwise null. */
  bootLow: number | null;
  bootHigh: number | null;
  used: 'paired-bootstrap-bca' | 'paired-bootstrap-percentile' | 't-paired-noninferiority' | 'bounded-range-exact';
  low: number;
  high: number;
  /** Why a fallback was chosen, if one was. */
  note: string | null;
}

function meanOf(xs: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i];
  return s / xs.length;
}

/**
 * One-sided (1-alpha) bounds on the mean of paired differences d (score points).
 *  1. sd == 0 (all differences equal k): inference from the data alone is impossible, so use the bounded-range exact
 *     argument: |d_i| <= 100, so if a fraction p of inputs lost the full range we would have seen none of them with
 *     probability (1-p)^n; hence p <= 1 - alpha^(1/n) and mean >= k - (k+100) p (upper: k + (100-k) p).
 *  2. n < BOOTSTRAP_MIN_N: Student t bound mean -/+ t_{1-alpha, n-1} sd / sqrt(n).
 *  3. otherwise: BCa bootstrap (B resamples, seeded mulberry32). z0 = Phi^-1(share of resample means below the sample
 *     mean), acceleration a from the jackknife; adjusted level alpha' = Phi(z0 + (z0 + z_alpha)/(1 - a (z0 + z_alpha))).
 *     Degenerate resamples (fewer than 20 distinct resample means, or z0 / a not finite) fall back to the plain
 *     percentile interval, and if that is degenerate too, to the t bound. The t bound is reported alongside.
 */
export function continuousBounds(diffs: number[], alpha = DEFAULT_ALPHA, seed = DEFAULT_SEED, iterations = 4000): ContinuousBounds {
  const n = diffs.length;
  if (n === 0) throw new Error('No samples');
  const mean = meanOf(diffs);
  let ss = 0;
  for (const x of diffs) ss += (x - mean) ** 2;
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  const tcrit = n > 1 ? tQuantile(1 - alpha, n - 1) : Infinity;
  const tLow = n > 1 ? mean - (tcrit * sd) / Math.sqrt(n) : -Infinity;
  const tHigh = n > 1 ? mean + (tcrit * sd) / Math.sqrt(n) : Infinity;
  const base = { mean, sd, tLow, tHigh, bootLow: null, bootHigh: null };

  if (sd === 0) {
    const p = 1 - Math.pow(alpha, 1 / n);
    return {
      ...base,
      used: 'bounded-range-exact',
      low: Math.max(-SCORE_RANGE, mean - (mean + SCORE_RANGE) * p),
      high: Math.min(SCORE_RANGE, mean + (SCORE_RANGE - mean) * p),
      note: 'Every paired difference is identical (zero variance); a bootstrap or t interval would collapse to a point, so the bounded-range exact bound was used.',
    };
  }
  if (n < BOOTSTRAP_MIN_N) {
    return {
      ...base,
      used: 't-paired-noninferiority',
      low: tLow,
      high: tHigh,
      note: `n=${n} is below ${BOOTSTRAP_MIN_N}; the t bound was used instead of the bootstrap.`,
    };
  }

  const rand = mulberry32(seed);
  const means = new Float64Array(iterations);
  for (let i = 0; i < iterations; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += diffs[(rand() * n) | 0];
    means[i] = s / n;
  }
  means.sort();
  const distinct = new Set(means).size;
  const q = (p: number): number => means[Math.min(iterations - 1, Math.max(0, Math.floor(p * iterations)))];
  const pctLow = q(alpha);
  const pctHigh = q(1 - alpha);
  if (distinct < 20) {
    return {
      ...base,
      bootLow: pctLow,
      bootHigh: pctHigh,
      used: 't-paired-noninferiority',
      low: tLow,
      high: tHigh,
      note: `Only ${distinct} distinct bootstrap means (degenerate resamples); the t bound was used.`,
    };
  }

  let below = 0;
  for (const m of means) if (m < mean) below++;
  const z0 = normalQuantile(Math.min(1 - 0.5 / iterations, Math.max(0.5 / iterations, below / iterations)));
  // Jackknife acceleration.
  const total = mean * n;
  let num = 0;
  let den = 0;
  const jk = diffs.map(x => (total - x) / (n - 1));
  const jmean = meanOf(jk);
  for (const j of jk) {
    num += (jmean - j) ** 3;
    den += (jmean - j) ** 2;
  }
  const acc = den > 0 ? num / (6 * Math.pow(den, 1.5)) : 0;
  const adj = (zq: number): number => {
    const w = z0 + zq;
    const den2 = 1 - acc * w;
    return den2 > 0 ? normalCdf(z0 + w / den2) : NaN;
  };
  const pL = adj(normalQuantile(alpha));
  const pH = adj(normalQuantile(1 - alpha));
  if (Number.isFinite(z0) && Number.isFinite(acc) && Number.isFinite(pL) && Number.isFinite(pH)) {
    return { ...base, bootLow: q(pL), bootHigh: q(pH), used: 'paired-bootstrap-bca', low: q(pL), high: q(pH), note: null };
  }
  return {
    ...base,
    bootLow: pctLow,
    bootHigh: pctHigh,
    used: 'paired-bootstrap-percentile',
    low: pctLow,
    high: pctHigh,
    note: 'BCa adjustment was degenerate; the percentile bootstrap was used.',
  };
}

/* ------------------------------------------------------------------ decision */

export interface PairedScore {
  baseline: number;
  candidate: number;
}

export interface NonInferiorityOptions {
  /** Margin in score points, declared before the run. */
  deltaMargin: number;
  alpha?: number;
  seed?: number;
  /** Inputs submitted (including those that errored); default = samples.length. */
  nSubmitted?: number;
  maxErrorRate?: number;
  bootstrapIterations?: number;
  /** Label for the reason text, e.g. "agreement". */
  metric?: string;
}

export interface NonInferiorityResult {
  decision: GateDecision;
  reason: string;
  method: GateMethod;
  nSubmitted: number;
  nUsable: number;
  minN: number;
  meanDiff: number;
  ciLow: number;
  ciHigh: number;
  deltaMargin: number;
  alpha: number;
  seed: number;
  baselineMean: number;
  candidateMean: number;
  errorRate: number;
  /** Whether the paired outcomes were all binary (0/100). */
  binary: boolean;
  /** Method-specific numbers for transparency (both binary bounds, t bound, discordant counts...). */
  details: Record<string, number | string | null>;
}

const fmt = (x: number): string => (Math.abs(x) < 0.005 ? '0.00' : x.toFixed(2));

/** Average repeated scores per input first; an input with no finite repeat score yields null (unusable). */
export function averageRepeats(scores: (number | null)[][]): (number | null)[] {
  return scores.map(rep => {
    const ok = rep.filter((x): x is number => x != null && Number.isFinite(x));
    return ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null;
  });
}

/** The non-inferiority decision for paired per-input scores (0..100). */
export function evaluateNonInferiority(samples: PairedScore[], opts: NonInferiorityOptions): NonInferiorityResult {
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const seed = opts.seed ?? DEFAULT_SEED;
  const delta = opts.deltaMargin;
  const maxErr = opts.maxErrorRate ?? DEFAULT_MAX_ERROR_RATE;
  const nUsable = samples.length;
  const nSubmitted = Math.max(opts.nSubmitted ?? nUsable, nUsable);
  const minN = minimumSampleSize(delta, alpha);
  const errorRate = nSubmitted > 0 ? 1 - nUsable / nSubmitted : 0;
  const baselineMean = nUsable ? meanOf(samples.map(s => s.baseline)) : 0;
  const candidateMean = nUsable ? meanOf(samples.map(s => s.candidate)) : 0;
  const common = { nSubmitted, nUsable, minN, deltaMargin: delta, alpha, seed, baselineMean, candidateMean, errorRate };
  if (nUsable === 0) {
    return {
      ...common,
      decision: 'inconclusive',
      reason: 'No input produced a usable paired score.',
      method: 'exact-binomial-noninferiority',
      meanDiff: 0,
      ciLow: -100,
      ciHigh: 100,
      binary: false,
      details: {},
    };
  }

  const binary = samples.every(s => (s.baseline === 0 || s.baseline === 100) && (s.candidate === 0 || s.candidate === 100));
  let method: GateMethod;
  let low: number;
  let high: number;
  let meanDiff: number;
  let details: Record<string, number | string | null>;
  if (binary) {
    const k = countBinary(samples.map(s => ({ baseline: s.baseline === 100, candidate: s.candidate === 100 })));
    const bb = binaryBounds(k, alpha);
    method = bb.used;
    low = bb.low;
    high = bb.high;
    meanDiff = bb.diff;
    details = {
      bothRight: k.a,
      baselineOnlyRight: k.b,
      candidateOnlyRight: k.c,
      bothWrong: k.d,
      discordant: k.b + k.c,
      exactLow: bb.exactLow,
      exactHigh: bb.exactHigh,
      newcombeLow: bb.newcombeLow,
      newcombeHigh: bb.newcombeHigh,
    };
  } else {
    const cb = continuousBounds(
      samples.map(s => s.candidate - s.baseline),
      alpha,
      seed,
      opts.bootstrapIterations,
    );
    method = cb.used;
    low = cb.low;
    high = cb.high;
    meanDiff = cb.mean;
    details = { sd: cb.sd, tLow: cb.tLow, tHigh: cb.tHigh, bootLow: cb.bootLow, bootHigh: cb.bootHigh, note: cb.note };
  }
  const base = { ...common, method, meanDiff, ciLow: low, ciHigh: high, binary, details };
  const metric = opts.metric ?? 'score';
  const bound = `${fmt(low)} (one-sided ${((1 - alpha) * 100).toFixed(1)}% lower bound on candidate minus baseline ${metric})`;

  if (high < -delta) {
    return {
      ...base,
      decision: 'failed',
      reason: `The upper bound on the change in ${metric} is ${fmt(high)} points, below the -${delta} point margin: the candidate is demonstrably worse than the margin allows.`,
    };
  }
  if (errorRate > maxErr) {
    return {
      ...base,
      decision: 'inconclusive',
      reason: `${nSubmitted - nUsable} of ${nSubmitted} inputs (${(errorRate * 100).toFixed(1)}%) failed or timed out, above the ${(maxErr * 100).toFixed(0)}% limit; dropping failed inputs could hide a regression.`,
    };
  }
  if (nUsable < minN) {
    const extra = low > -delta ? ` (the ${metric} bound ${bound} looks acceptable but is not trustworthy at this size)` : '';
    return {
      ...base,
      decision: 'inconclusive',
      reason: `n=${nUsable} is below the minimum ${minN} needed to demonstrate a ${delta}-point margin at alpha=${alpha}${extra}.`,
    };
  }
  if (low > -delta) {
    return {
      ...base,
      decision: 'validated',
      reason: `Lower bound ${bound} is above the -${delta} point margin with n=${nUsable} (minimum ${minN}).`,
    };
  }
  return {
    ...base,
    decision: 'inconclusive',
    reason: `Lower bound ${bound} is not above the -${delta} point margin, and the upper bound ${fmt(high)} does not show the candidate is worse than the margin: more data is needed.`,
  };
}
