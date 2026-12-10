/**
 * Statistical replay: runs the current and the candidate version on the same inputs, scores each pair, and decides
 * with the non-inferiority test in ./noninferiority. This is the NEW API (`runEvaluation`); the old `runReplay`
 * in ./replay stays for the current routes until the lead migrates them (see `toLegacyReport`).
 *
 * Privacy: only scores, latencies, costs and token counts are kept per sample. Raw model text lives in memory
 * during the run and is dropped afterwards; at most 5 example pairs are returned, redacted and truncated.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CallSite, Recommendation, ValidationReport } from '../../../lib/types';
import type { EvaluationSummary } from '../../contracts/evaluation';
import { completeJson, type Llm, type LlmUsage } from '../llm';
import { redactSecrets } from '../risk/rules';
import { costPerCall } from '../tokenwise/pricing';
import { cleanInputs, SYNTHETIC_WARNING } from './inputs';
import { ledgerEntryFrom } from './ledger';
import {
  averageRepeats,
  DEFAULT_ALPHA,
  DEFAULT_MAX_ERROR_RATE,
  DEFAULT_SEED,
  evaluateNonInferiority,
  type GateMethod,
  type NonInferiorityResult,
} from './noninferiority';
import {
  assertionPair,
  classificationPair,
  detectTaskType,
  extractionPair,
  judgePair,
  judgeStats,
  selectMetric,
  structuredPair,
  type Assertion,
  type JudgeSample,
  type JudgeStats,
  type MetricChoice,
  type PairedScoreRow,
  type TaskType,
} from './scoring';
import {
  callWithRetry,
  candidateOf,
  estimateReplayCost,
  isAbort,
  MIN_INPUTS,
  ProviderError,
  supportsTemperature,
  type CallResult,
  type ModelCaller,
  type ReplayInput,
  type RetryOptions,
} from './replay';

/** Max characters of an example kept in a result. */
const EXAMPLE_CHARS = 400;
const MAX_EXAMPLES = 5;
/** The run is stopped when spend exceeds the confirmed cost by this factor. */
const COST_CEILING_FACTOR = 1.5;
/** A confirmed estimate may be exceeded by this factor before a run is refused (the estimate is approximate). */
const COST_CONFIRM_TOLERANCE = 1.1;

export interface EvaluationOptions {
  site: CallSite;
  rec: Recommendation;
  inputs: ReplayInput[];
  inputsSource: 'uploaded' | 'synthetic';
  caller: ModelCaller;
  /** Non-inferiority margin in score points (0..100), declared before the run. */
  deltaMargin: number;
  alpha?: number;
  seed?: number;
  /** Pinned sampling temperature for both versions (default 0). Recorded in the result. */
  temperature?: number;
  /** Repeated runs per input; scores are averaged per input first (default 1). */
  repeats?: number;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
  sleep?: RetryOptions['sleep'];
  /** Millisecond clock, injectable for tests (default performance.now). */
  now?: () => number;
  signal?: AbortSignal;
  assertions?: Assertion[];
  taskType?: TaskType;
  judge?: Llm;
  judgeUsage?: LlmUsage;
  maxErrorRate?: number;
  bootstrapIterations?: number;
  /** The cost estimate (USD) the user confirmed; the run is refused if the new estimate exceeds it, and stopped at 1.5x. */
  confirmedCostUsd?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface SampleRow {
  index: number;
  baselineScore: number;
  candidateScore: number;
  diff: number;
  repeatsUsed: number;
  baselineLatencyMs: number;
  candidateLatencyMs: number;
  baselineCostUsd: number;
  candidateCostUsd: number;
  baselineTokens: { input: number; output: number };
  candidateTokens: { input: number; output: number };
}

export interface EvaluationExample {
  input: string;
  baseline: string;
  candidate: string;
  score: number;
}

/** EvaluationSummary (lead contract) plus what the methodology needs; `method` may use the extra fallback labels. */
export type EvaluationResult = Omit<EvaluationSummary, 'method'> & {
  method: GateMethod;
  metricDescription: string;
  /** Baseline is compared with the candidate model in `candidateModel`. */
  baselineModel: string;
  candidateModel: string;
  temperature: number;
  /** False when a model does not accept a pinned temperature (OpenAI reasoning families). */
  temperatureApplied: boolean;
  repeats: number;
  errorRate: number;
  nProviderErrors: number;
  nTimeouts: number;
  nExcluded: number;
  binary: boolean;
  details: NonInferiorityResult['details'];
  judge: JudgeStats | null;
  warnings: string[];
};

export interface EvaluationRun {
  summary: EvaluationResult;
  rows: SampleRow[];
  examples: EvaluationExample[];
}

const Verdict = z.object({ better: z.enum(['A', 'B', 'tie']) });

const percentile = (sorted: number[], p: number): number =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : 0;
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const trunc = (s: string): string => redactSecrets(s).slice(0, EXAMPLE_CHARS);

async function pool<T>(items: T[], limit: number, signal: AbortSignal | undefined, fn: (t: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (next < items.length && !signal?.aborted) {
        const i = next++;
        await fn(items[i], i);
      }
    }),
  );
}

interface Collected {
  inp: ReplayInput;
  reps: { b: CallResult; c: CallResult }[];
  judge: JudgeSample | null;
  judgeFailed: boolean;
}

/** Runs the replay and the non-inferiority analysis. Throws on fewer than MIN_INPUTS inputs, on abort, and on a cost refusal. */
export async function runEvaluation(opts: EvaluationOptions): Promise<EvaluationRun> {
  const { site, rec, caller } = opts;
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const seed = opts.seed ?? DEFAULT_SEED;
  const temperature = opts.temperature ?? 0;
  const repeats = Math.max(1, Math.floor(opts.repeats ?? 1));
  const now = opts.now ?? ((): number => performance.now());
  const warnings: string[] = [];

  const cleaned = cleanInputs(opts.inputs);
  warnings.push(...cleaned.warnings);
  const inputs = cleaned.inputs;
  if (inputs.length < MIN_INPUTS)
    throw new Error(`At least ${MIN_INPUTS} test inputs are needed; ${inputs.length} usable ones were given.`);
  if (opts.inputsSource === 'synthetic') warnings.push(SYNTHETIC_WARNING);

  const cand = candidateOf(site, rec);
  const estimate = estimateReplayCost(site, rec, inputs.length) * repeats;
  if (opts.confirmedCostUsd != null && estimate > opts.confirmedCostUsd * COST_CONFIRM_TOLERANCE + 1e-9) {
    throw new Error(
      `The replay would cost about $${estimate.toFixed(4)}, more than the $${opts.confirmedCostUsd.toFixed(4)} you confirmed. Confirm the new estimate first.`,
    );
  }
  const ceiling = opts.confirmedCostUsd != null ? opts.confirmedCostUsd * COST_CEILING_FACTOR : Infinity;
  const temperatureApplied = supportsTemperature(site.model) && supportsTemperature(cand.model);
  if (!temperatureApplied)
    warnings.push(
      'A reasoning model does not accept a pinned temperature; it was omitted for that model, so results include sampling noise.',
    );

  const maxTokens = site.maxTokens ?? Math.max(64, site.outputTokens * 3);
  const retry: RetryOptions = {
    retries: opts.retries,
    baseDelayMs: opts.baseDelayMs,
    timeoutMs: opts.timeoutMs,
    sleep: opts.sleep,
    signal: opts.signal,
  };
  const timed: ModelCaller = async req => {
    const t0 = now();
    const r = await caller(req);
    return { ...r, latencyMs: r.latencyMs ?? now() - t0 }; // a transport that measured its own latency wins
  };

  let spent = 0;
  let nProviderErrors = 0;
  let nTimeouts = 0;
  let done = 0;
  const price = (model: string, r: CallResult): number => costPerCall(model, r.inputTokens, r.outputTokens) ?? 0;
  const callArm = async (model: string, system: string | null, input: string): Promise<CallResult | null> => {
    if (spent > ceiling) {
      nProviderErrors++;
      return null;
    }
    try {
      const r = await callWithRetry(timed, { model, system, input, maxTokens, temperature, seed }, retry);
      spent += price(model, r);
      return r;
    } catch (e) {
      if (isAbort(e)) throw e;
      if (e instanceof ProviderError && e.kind === 'timeout') nTimeouts++;
      else nProviderErrors++;
      return null;
    }
  };

  const collected: Collected[] = new Array(inputs.length);
  await pool(inputs, opts.concurrency ?? 4, opts.signal, async (inp, i) => {
    const reps: Collected['reps'] = [];
    for (let r = 0; r < repeats; r++) {
      const [b, c] = await Promise.all([
        callArm(site.model, site.systemPrompt?.text ?? null, inp.input),
        callArm(cand.model, cand.system, inp.input),
      ]);
      if (b && c) reps.push({ b, c });
    }
    collected[i] = { inp, reps, judge: null, judgeFailed: false };
    opts.onProgress?.(++done, inputs.length);
  });
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const usable = collected.filter((c): c is Collected => !!c && c.reps.length > 0);
  const task = opts.taskType ?? detectTaskType(usable.map(u => u.reps[0].b.text));
  const allLabelled = inputs.every(i => i.label != null);
  const choice: MetricChoice = selectMetric({
    taskType: task,
    hasAssertions: !!opts.assertions?.length,
    allLabelled,
    someLabelled: inputs.some(i => i.label != null),
    judgeAvailable: !!opts.judge?.available,
  });
  warnings.push(...choice.warnings);

  // Judge (free text only): two position-swapped verdicts per input, on the first repeat.
  let judgeSummary: JudgeStats | null = null;
  const useJudge = choice.metric === 'judge-winrate';
  if (useJudge && opts.judge) {
    const llm = opts.judge;
    const usage = opts.judgeUsage ?? { inputTokens: 0, outputTokens: 0 };
    const ask = (input: string, a: string, b: string): Promise<z.infer<typeof Verdict> | null> =>
      completeJson(
        llm,
        {
          tier: 'deep',
          maxTokens: 50,
          system:
            'You compare two answers to the same request. Judge correctness, completeness and following the instructions. Length alone is not quality. Reply with JSON {"better":"A"|"B"|"tie"}.',
          user: `<repository>\nRequest:\n${input}\n\nAnswer A:\n${a}\n\nAnswer B:\n${b}\n</repository>`,
        },
        Verdict,
        usage,
      );
    await pool(usable, opts.concurrency ?? 4, opts.signal, async u => {
      const { b, c } = u.reps[0];
      const r1 = await ask(u.inp.input, b.text, c.text);
      const r2 = await ask(u.inp.input, c.text, b.text);
      if (!r1 || !r2) u.judgeFailed = true;
      else u.judge = judgePair(r1.better, r2.better);
    });
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    judgeSummary = judgeStats(usable.flatMap(u => (u.judge ? [u.judge] : [])));
    warnings.push(...judgeSummary.warnings);
  }

  const scoreRep = (u: Collected, rep: { b: CallResult; c: CallResult }): PairedScoreRow | null => {
    const { b, c } = rep;
    if (opts.assertions?.length) return assertionPair(b.text, c.text, opts.assertions);
    switch (choice.metric) {
      case 'accuracy':
      case 'agreement':
        return classificationPair(b.text, c.text, choice.metric === 'accuracy' ? u.inp.label : undefined);
      case 'structured-field-match':
        return structuredPair(b.text, c.text);
      case 'extraction-f1':
        return extractionPair(b.text, c.text, allLabelled ? u.inp.label : undefined);
      default:
        return extractionPair(b.text, c.text);
    }
  };

  const rows: SampleRow[] = [];
  let nExcluded = 0;
  const baseLat: number[] = [];
  const candLat: number[] = [];
  const baseCost: number[] = [];
  const candCost: number[] = [];
  let totalCost = 0;
  const inTok = { b: 0, c: 0 };
  const outTok = { b: 0, c: 0 };
  for (const u of usable) {
    const idx = collected.indexOf(u);
    let pairRow: PairedScoreRow | null;
    if (useJudge) pairRow = u.judge ? u.judge.row : null;
    else {
      const per = u.reps.map(rep => scoreRep(u, rep));
      if (per.every(p => p === null)) {
        nExcluded++;
        continue;
      }
      const bAvg = averageRepeats(per.map(p => [p ? p.baseline : null]));
      const cAvg = averageRepeats(per.map(p => [p ? p.candidate : null]));
      const okB = bAvg.filter((x): x is number => x != null);
      const okC = cAvg.filter((x): x is number => x != null);
      pairRow = { baseline: mean(okB), candidate: mean(okC) };
    }
    for (const rep of u.reps) {
      const bc = price(site.model, rep.b);
      const cc = price(cand.model, rep.c);
      baseLat.push(rep.b.latencyMs ?? 0);
      candLat.push(rep.c.latencyMs ?? 0);
      baseCost.push(bc);
      candCost.push(cc);
      totalCost += bc + cc;
      inTok.b += rep.b.inputTokens;
      inTok.c += rep.c.inputTokens;
      outTok.b += rep.b.outputTokens;
      outTok.c += rep.c.outputTokens;
    }
    if (!pairRow) continue; // judge failed: counts as an unusable input (error), not as a quality signal
    const nb = u.reps.length;
    rows.push({
      index: idx,
      baselineScore: pairRow.baseline,
      candidateScore: pairRow.candidate,
      diff: pairRow.candidate - pairRow.baseline,
      repeatsUsed: nb,
      baselineLatencyMs: mean(u.reps.map(r => r.b.latencyMs ?? 0)),
      candidateLatencyMs: mean(u.reps.map(r => r.c.latencyMs ?? 0)),
      baselineCostUsd: mean(u.reps.map(r => price(site.model, r.b))),
      candidateCostUsd: mean(u.reps.map(r => price(cand.model, r.c))),
      baselineTokens: { input: mean(u.reps.map(r => r.b.inputTokens)), output: mean(u.reps.map(r => r.b.outputTokens)) },
      candidateTokens: { input: mean(u.reps.map(r => r.c.inputTokens)), output: mean(u.reps.map(r => r.c.outputTokens)) },
    });
  }

  if (costPerCall(site.model, 1, 1) === null) warnings.push(`No price is known for ${site.model}; its cost is reported as 0.`);
  if (costPerCall(cand.model, 1, 1) === null) warnings.push(`No price is known for ${cand.model}; its cost is reported as 0.`);
  if (nExcluded)
    warnings.push(
      `${nExcluded} inputs were excluded because the current version's output was not valid JSON (no signal to compare against).`,
    );

  const analysis = evaluateNonInferiority(
    rows.map(r => ({ baseline: r.baselineScore, candidate: r.candidateScore })),
    {
      deltaMargin: opts.deltaMargin,
      alpha,
      seed,
      nSubmitted: inputs.length - nExcluded,
      maxErrorRate: opts.maxErrorRate ?? DEFAULT_MAX_ERROR_RATE,
      bootstrapIterations: opts.bootstrapIterations,
      metric: choice.metric,
    },
  );

  const order = rows.map((r, i) => [r.diff, i] as const).sort((a, b) => a[0] - b[0]);
  const picked = analysis.decision === 'validated' ? order.slice(0, 3).concat(order.slice(-2)) : order.slice(0, MAX_EXAMPLES);
  const seen = new Set<number>();
  const examples: EvaluationExample[] = [];
  for (const [d, i] of picked) {
    if (seen.has(i) || examples.length >= MAX_EXAMPLES) continue;
    seen.add(i);
    const u = collected[rows[i].index];
    examples.push({ input: trunc(u.inp.input), baseline: trunc(u.reps[0].b.text), candidate: trunc(u.reps[0].c.text), score: d });
  }

  const bl = [...baseLat].sort((a, b) => a - b);
  const cl = [...candLat].sort((a, b) => a - b);
  const summary: EvaluationResult = {
    decision: analysis.decision,
    reason: analysis.reason,
    metric: choice.metric,
    method: analysis.method,
    nSubmitted: inputs.length,
    nUsable: analysis.nUsable,
    minN: analysis.minN,
    meanDiff: analysis.meanDiff,
    ciLow: analysis.ciLow,
    ciHigh: analysis.ciHigh,
    deltaMargin: opts.deltaMargin,
    alpha,
    seed,
    baselineMean: analysis.baselineMean,
    candidateMean: analysis.candidateMean,
    latencyMs: {
      baselineP50: percentile(bl, 0.5),
      baselineP95: percentile(bl, 0.95),
      candidateP50: percentile(cl, 0.5),
      candidateP95: percentile(cl, 0.95),
    },
    costUsd: { baselinePerCall: mean(baseCost), candidatePerCall: mean(candCost), evaluationTotal: totalCost },
    inputsSource: opts.inputsSource,
    metricDescription: choice.description,
    baselineModel: site.model,
    candidateModel: cand.model,
    temperature,
    temperatureApplied,
    repeats,
    errorRate: analysis.errorRate,
    nProviderErrors,
    nTimeouts,
    nExcluded,
    binary: analysis.binary,
    details: analysis.details,
    judge: judgeSummary,
    warnings,
  };
  // Drop raw text: only `examples` (redacted, truncated) leaves this function.
  return { summary, rows, examples };
}

/**
 * Adapter for the current routes and UI: maps an evaluation to the old ValidationReport. `passed` is true only for
 * 'validated'. `ci` is [one-sided lower bound, one-sided upper bound]; the monthly saving is measured per-call
 * saving x the ASSUMED volume (see ledger.ts) and is never negative.
 */
export function toLegacyReport(run: EvaluationRun, site: CallSite, rec: Recommendation): ValidationReport {
  const s = run.summary;
  return {
    id: randomUUID(),
    recId: rec.id,
    siteId: site.id,
    createdAt: new Date().toISOString(),
    inputsSource: s.inputsSource,
    n: s.nUsable,
    scoring: `${s.metricDescription} Decision: ${s.decision}. ${s.reason}`,
    baseline: { model: s.baselineModel, costPerCall: s.costUsd.baselinePerCall },
    candidate: { model: s.candidateModel, costPerCall: s.costUsd.candidatePerCall },
    meanDiff: s.meanDiff,
    ci: [s.ciLow, s.ciHigh],
    delta: s.deltaMargin,
    passed: s.decision === 'validated',
    examples: run.examples,
    errors: s.nSubmitted - s.nUsable,
    monthlySaving: Math.max(0, ledgerEntryFrom(s, site).monthlyIfVolumeHolds),
    decision: s.decision,
    reason: s.reason,
    assumedMonthlyCalls: site.callsPerMonth,
    volumeSource: site.callsSource,
  };
}
