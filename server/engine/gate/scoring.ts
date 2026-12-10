// Scoring functions. Each returns a per-sample difference (candidate minus baseline) on a 100-point scale.

export type TaskType = 'classification' | 'structured' | 'extraction' | 'free-text';

export interface Assertion {
  type: 'contains' | 'regex' | 'json-path-equals' | 'max-length';
  value: string;
  path?: string;
}

export const normLabel = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, '')
    .trim()
    .replace(/\s+/g, ' ');

export function detectTaskType(baselineOutputs: string[]): TaskType {
  const json = baselineOutputs.filter(o => {
    try {
      const v = JSON.parse(o.trim());
      return typeof v === 'object' && v !== null;
    } catch {
      return false;
    }
  }).length;
  if (json >= baselineOutputs.length * 0.8) return 'structured';
  const short = baselineOutputs.filter(o => o.trim().split(/\s+/).length <= 4).length;
  if (short >= baselineOutputs.length * 0.8) return 'classification';
  return 'free-text';
}

/** Classification: agreement with labels if given, otherwise with the baseline output. */
export function classificationDiff(base: string, cand: string, label?: string): number {
  if (label != null) return (normLabel(cand) === normLabel(label) ? 100 : 0) - (normLabel(base) === normLabel(label) ? 100 : 0);
  return normLabel(cand) === normLabel(base) ? 0 : -100;
}

function flatten(v: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) flatten(x, prefix ? `${prefix}.${k}` : k, out);
  else out[prefix] = JSON.stringify(v);
  return out;
}

/** Structured output: schema validity (parses, same keys) and exact match per field, relative to the baseline. */
export function structuredDiff(base: string, cand: string): number {
  let b: unknown, c: unknown;
  try {
    b = JSON.parse(base.trim());
  } catch {
    return 0;
  } // baseline itself invalid: no signal
  try {
    c = JSON.parse(cand.trim());
  } catch {
    return -100;
  }
  const fb = flatten(b),
    fc = flatten(c);
  const keys = Object.keys(fb);
  if (!keys.length) return 0;
  const match = keys.filter(k => fc[k] === fb[k]).length;
  return (match / keys.length) * 100 - 100;
}

/** Extraction: token-set F1 of the candidate against the baseline (or a label). */
export function f1(a: string, b: string): number {
  const ta = normLabel(a).split(' ').filter(Boolean),
    tb = normLabel(b).split(' ').filter(Boolean);
  if (!ta.length && !tb.length) return 1;
  const sb = new Map<string, number>();
  for (const t of tb) sb.set(t, (sb.get(t) ?? 0) + 1);
  let inter = 0;
  for (const t of ta) {
    const n = sb.get(t) ?? 0;
    if (n) {
      inter++;
      sb.set(t, n - 1);
    }
  }
  if (!inter) return 0;
  const p = inter / ta.length,
    r = inter / tb.length;
  return (2 * p * r) / (p + r);
}
export function extractionDiff(base: string, cand: string, label?: string): number {
  if (label != null) return (f1(cand, label) - f1(base, label)) * 100;
  return (f1(cand, base) - 1) * 100;
}

function jsonPath(v: unknown, path: string): unknown {
  return path
    .replace(/^\$\.?/, '')
    .split('.')
    .filter(Boolean)
    .reduce<unknown>((a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined), v);
}
export function assertionScore(out: string, assertions: Assertion[]): number {
  if (!assertions.length) return 100;
  const pass = assertions.filter(a => {
    if (a.type === 'contains') return out.includes(a.value);
    if (a.type === 'regex') {
      try {
        return new RegExp(a.value).test(out);
      } catch {
        return false;
      }
    }
    if (a.type === 'max-length') return out.length <= Number(a.value);
    try {
      return JSON.stringify(jsonPath(JSON.parse(out), a.path ?? '')) === JSON.stringify(JSON.parse(a.value));
    } catch {
      return false;
    }
  }).length;
  return (pass / assertions.length) * 100;
}

/**
 * Pairwise judge result for one sample, from two runs with positions swapped.
 * Each verdict is which output is better: 'A', 'B' or 'tie'. Candidate is B in run 1 and A in run 2.
 * Returns +100 (candidate better), -100 (worse) or 0, averaged across the two runs, and whether they agreed.
 */
export function judgeDiff(run1: 'A' | 'B' | 'tie', run2: 'A' | 'B' | 'tie'): { diff: number; consistent: boolean } {
  const v1 = run1 === 'B' ? 100 : run1 === 'A' ? -100 : 0;
  const v2 = run2 === 'A' ? 100 : run2 === 'B' ? -100 : 0;
  return { diff: (v1 + v2) / 2, consistent: v1 === v2 };
}

/* ------------------------------------------------------------------------------------------------
 * Paired per-sample scores for the non-inferiority analysis (server/engine/gate/noninferiority.ts).
 * Each scorer returns { baseline, candidate } on a 0..100 scale, so d = candidate - baseline. The older *Diff
 * helpers above are kept (deprecated) for the legacy runReplay.
 * ---------------------------------------------------------------------------------------------- */

export interface PairedScoreRow {
  baseline: number;
  candidate: number;
}

export type MetricKind = 'binary' | 'continuous';

export interface MetricChoice {
  /** Short machine name recorded in the summary (`metric`). */
  metric: string;
  kind: MetricKind;
  /** Plain-language description shown next to the result. It says exactly what is (not) being measured. */
  description: string;
  warnings: string[];
}

export interface MetricOptions {
  taskType: TaskType;
  hasAssertions: boolean;
  /** Every input has a label. */
  allLabelled: boolean;
  someLabelled: boolean;
  judgeAvailable: boolean;
}

/** Explicit metric selection per task type, recorded with the result. */
export function selectMetric(o: MetricOptions): MetricChoice {
  if (o.hasAssertions) {
    return {
      metric: 'assertion-pass-rate',
      kind: 'continuous',
      description: 'Share of your assertions that each output satisfies.',
      warnings: [],
    };
  }
  if (o.taskType === 'classification') {
    if (o.allLabelled)
      return { metric: 'accuracy', kind: 'binary', description: 'Accuracy of each version against your labels.', warnings: [] };
    const warnings = [
      'Without labels this measures AGREEMENT WITH THE CURRENT VERSION, not accuracy: a candidate that is right where the baseline was wrong still counts as a disagreement.',
    ];
    if (o.someLabelled) warnings.push('Only some inputs have labels, so labels were ignored.');
    return {
      metric: 'agreement',
      kind: 'binary',
      description: 'Agreement of the candidate with the current version (not accuracy).',
      warnings,
    };
  }
  if (o.taskType === 'structured') {
    return {
      metric: 'structured-field-match',
      kind: 'continuous',
      description: 'Candidate output is valid JSON and matches the current version field by field.',
      warnings: [],
    };
  }
  if (o.taskType === 'extraction') {
    return {
      metric: 'extraction-f1',
      kind: 'continuous',
      description: o.allLabelled
        ? 'Token F1 of each version against your labels.'
        : 'Token F1 of the candidate against the current version.',
      warnings: [],
    };
  }
  if (o.judgeAvailable) {
    return {
      metric: 'judge-winrate',
      kind: 'continuous',
      description: 'Pairwise judge model, each pair judged twice with positions swapped (win = 100, tie = 50, loss = 0).',
      warnings: ['A judge model has its own biases; treat its win-rate as indicative.'],
    };
  }
  return {
    metric: 'word-overlap',
    kind: 'continuous',
    description: 'Word overlap with the current version.',
    warnings: ['No judge model is configured, so free text is only compared by word overlap, which is NOT a measure of quality.'],
  };
}

/** Per-sample paired score for a classification task. */
export function classificationPair(base: string, cand: string, label?: string): PairedScoreRow {
  if (label != null) {
    return { baseline: normLabel(base) === normLabel(label) ? 100 : 0, candidate: normLabel(cand) === normLabel(label) ? 100 : 0 };
  }
  return { baseline: 100, candidate: normLabel(cand) === normLabel(base) ? 100 : 0 };
}

/** Structured output; null when the baseline itself is not valid JSON (no signal, the sample is excluded). */
export function structuredPair(base: string, cand: string): PairedScoreRow | null {
  try {
    JSON.parse(base.trim());
  } catch {
    return null;
  }
  return { baseline: 100, candidate: 100 + structuredDiff(base, cand) };
}

export function extractionPair(base: string, cand: string, label?: string): PairedScoreRow {
  if (label != null) return { baseline: f1(base, label) * 100, candidate: f1(cand, label) * 100 };
  return { baseline: 100, candidate: f1(cand, base) * 100 };
}

export function assertionPair(base: string, cand: string, assertions: Assertion[]): PairedScoreRow {
  return { baseline: assertionScore(base, assertions), candidate: assertionScore(cand, assertions) };
}

export type Verdict = 'A' | 'B' | 'tie';

export interface JudgeSample {
  row: PairedScoreRow;
  consistent: boolean;
  run1: Verdict;
  run2: Verdict;
}

/**
 * Judge pair. run1 shows (baseline=A, candidate=B); run2 shows the swapped order (candidate=A, baseline=B).
 * Win-rate scale: candidate wins both = 100, ties = 50, loses = 0; the baseline is fixed at 50, so d = diff / 2.
 */
export function judgePair(run1: Verdict, run2: Verdict): JudgeSample {
  const { diff, consistent } = judgeDiff(run1, run2);
  return { row: { baseline: 50, candidate: 50 + diff / 2 }, consistent, run1, run2 };
}

export interface JudgeStats {
  n: number;
  /** Share of samples where both orderings gave the same preference. */
  consistencyRate: number;
  tieRate: number;
  /** Share of non-tie verdicts that picked the FIRST position, over both orderings. 0.5 means no position bias. */
  firstPositionShare: number;
  warnings: string[];
}

export function judgeStats(samples: JudgeSample[]): JudgeStats {
  const n = samples.length;
  if (!n) return { n: 0, consistencyRate: 0, tieRate: 0, firstPositionShare: 0.5, warnings: [] };
  const verdicts = samples.flatMap(s => [s.run1, s.run2]);
  const ties = verdicts.filter(v => v === 'tie').length;
  const decisive = verdicts.length - ties;
  const firstPick = verdicts.filter(v => v === 'A').length;
  const consistencyRate = samples.filter(s => s.consistent).length / n;
  const firstPositionShare = decisive ? firstPick / decisive : 0.5;
  const warnings: string[] = [];
  if (consistencyRate < 0.7) {
    warnings.push(
      `The judge agreed with itself on only ${(consistencyRate * 100).toFixed(0)}% of position-swapped pairs; its verdicts are noisy.`,
    );
  }
  if (decisive >= 20 && Math.abs(firstPositionShare - 0.5) > 0.15) {
    warnings.push(
      `Position bias: the judge picked the first-listed answer ${(firstPositionShare * 100).toFixed(0)}% of the time (50% expected without bias).`,
    );
  }
  return { n, consistencyRate, tieRate: ties / verdicts.length, firstPositionShare, warnings };
}

/** Optional embedding similarity (cosine, scaled to 0..100). Off by default: the caller supplies the embeddings. */
export function cosineScore(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return Math.max(0, (dot / Math.sqrt(na * nb)) * 100);
}
