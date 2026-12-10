import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallSite, Recommendation } from '../../lib/types';
import { runEvaluation, toLegacyReport } from '../../server/engine/gate/evaluate';
import { ledgerEntryFrom } from '../../server/engine/gate/ledger';
import {
  callWithRetry,
  httpCaller,
  ProviderError,
  type CallResult,
  type ModelCaller,
  type ModelRequest,
} from '../../server/engine/gate/replay';
import { costPerCall } from '../../server/engine/tokenwise/pricing';

const site: CallSite = {
  id: 'a.ts#label',
  file: 'a.ts',
  fn: 'label',
  lines: [1, 5],
  provider: 'OpenAI',
  api: 'chat.completions',
  model: 'gpt-4o',
  modelResolved: 'literal',
  inLoop: false,
  maxTokens: 5,
  streaming: false,
  tools: false,
  hasTimeout: false,
  hasRetry: true,
  systemPrompt: { text: 'Reply with one word: yes or no.', tokens: 8, tokensEstimated: true, source: 'inline', static: true },
  inputTokens: 258,
  outputTokens: 5,
  outputTokensSource: 'max-tokens',
  callsPerMonth: 100_000,
  callsSource: 'default',
  flags: [],
  quality: 'unvalidated',
};
const rec: Recommendation = {
  id: 'R1',
  siteId: site.id,
  kind: 'model-fit',
  title: 'Try gpt-4o-mini',
  detail: '',
  saving: { low: 1, high: 2 },
  qualityRisk: 'medium',
  status: 'unvalidated',
  change: { del: [], add: [] },
  candidate: { model: 'gpt-4o-mini' },
  replayable: true,
};
const makeInputs = (n: number): { input: string }[] =>
  Array.from({ length: n }, (_, i) => ({ input: `ticket ${i}: customer asks question number ${i}` }));
const idx = (input: string): number => Number(/ticket (\d+)/.exec(input)?.[1]);
const ok = (text: string, latencyMs?: number): CallResult => ({
  text,
  inputTokens: 260,
  outputTokens: 1,
  ...(latencyMs != null ? { latencyMs } : {}),
});
const noSleep = (): Promise<void> => Promise.resolve();

afterEach(() => {
  vi.useRealTimers();
});

describe('retry and error classification', () => {
  const req: Omit<ModelRequest, 'signal'> = { model: 'gpt-4o', system: null, input: 'x', maxTokens: 5 };
  it('does not retry a 4xx (bad request / auth)', async () => {
    const caller = vi.fn<ModelCaller>().mockRejectedValue(new ProviderError('OpenAI answered 401', 401, 'http'));
    await expect(callWithRetry(caller, req, { sleep: noSleep })).rejects.toThrow(/401/);
    expect(caller).toHaveBeenCalledTimes(1);
  });
  it('retries 429 with exponential backoff, honouring Retry-After when longer', async () => {
    const delays: number[] = [];
    const caller = vi
      .fn<ModelCaller>()
      .mockRejectedValueOnce(new ProviderError('429', 429, 'http'))
      .mockRejectedValueOnce(new ProviderError('429', 429, 'http', 5000))
      .mockResolvedValue(ok('yes'));
    const r = await callWithRetry(caller, req, { baseDelayMs: 500, sleep: async ms => void delays.push(ms) });
    expect(r.text).toBe('yes');
    expect(caller).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([500, 5000]);
  });
  it('retries 5xx, gives up after the retry budget, and rethrows the last error', async () => {
    const caller = vi.fn<ModelCaller>().mockRejectedValue(new ProviderError('503', 503, 'http'));
    await expect(callWithRetry(caller, req, { retries: 2, sleep: noSleep })).rejects.toThrow(/503/);
    expect(caller).toHaveBeenCalledTimes(3);
  });
  it('backs off on fake timers without real waiting (default sleep)', async () => {
    vi.useFakeTimers();
    const caller = vi
      .fn<ModelCaller>()
      .mockRejectedValueOnce(new ProviderError('429', 429, 'http'))
      .mockResolvedValue(ok('yes'));
    const p = callWithRetry(caller, req, { baseDelayMs: 1000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(caller).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect((await p).text).toBe('yes');
    expect(caller).toHaveBeenCalledTimes(2);
  });
  it('times out a hanging request and treats the timeout as retryable', async () => {
    vi.useFakeTimers();
    const caller = vi.fn<ModelCaller>().mockImplementation(() => new Promise(() => undefined));
    const p = callWithRetry(caller, req, { retries: 1, timeoutMs: 1000, baseDelayMs: 100 });
    const assertion = expect(p).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(1000 + 100 + 1000);
    await assertion;
    expect(caller).toHaveBeenCalledTimes(2);
  });
  it('stops immediately on abort and does not retry', async () => {
    const ctl = new AbortController();
    const caller = vi.fn<ModelCaller>().mockImplementation(async () => {
      ctl.abort();
      throw new ProviderError('503', 503, 'http');
    });
    await expect(callWithRetry(caller, req, { signal: ctl.signal, sleep: noSleep })).rejects.toMatchObject({ name: 'AbortError' });
    expect(caller).toHaveBeenCalledTimes(1);
  });
});

describe('provider request bodies (audit C-4)', () => {
  const fakeFetch = (status = 200): { fetchImpl: typeof fetch; bodies: Record<string, unknown>[] } => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const json = url.includes('openai')
        ? { choices: [{ message: { content: 'yes' } }], usage: { prompt_tokens: 10, completion_tokens: 1 } }
        : { content: [{ type: 'text', text: 'yes' }], usage: { input_tokens: 10, output_tokens: 1 } };
      return new Response(status === 200 ? JSON.stringify(json) : 'nope', { status });
    }) as unknown as typeof fetch;
    return { fetchImpl, bodies };
  };
  const r: ModelRequest = { model: 'x', system: 's', input: 'i', maxTokens: 5, seed: 7 };
  it('pins temperature 0 by default for OpenAI and sends the seed', async () => {
    const f = fakeFetch();
    await httpCaller('openai', 'k', f.fetchImpl)({ ...r, model: 'gpt-4o' });
    expect(f.bodies[0]).toMatchObject({ temperature: 0, seed: 7 });
  });
  it('pins the temperature for Anthropic (which has no seed parameter) and honours a configured value', async () => {
    const f = fakeFetch();
    await httpCaller('anthropic', 'k', f.fetchImpl)({ ...r, model: 'claude-3-5-haiku', temperature: 0.3 });
    expect(f.bodies[0]).toMatchObject({ temperature: 0.3 });
    expect(f.bodies[0]).not.toHaveProperty('seed');
  });
  it('omits temperature for reasoning models that reject it', async () => {
    const f = fakeFetch();
    await httpCaller('openai', 'k', f.fetchImpl)({ ...r, model: 'o3-mini' });
    expect(f.bodies[0]).not.toHaveProperty('temperature');
  });
  it('maps HTTP errors to ProviderError with the status so 4xx is not retried and 429 is', async () => {
    const bad = httpCaller('openai', 'k', fakeFetch(400).fetchImpl);
    await expect(callWithRetry(bad, { ...r, model: 'gpt-4o' }, { sleep: noSleep })).rejects.toMatchObject({ status: 400 });
    const f = fakeFetch(429);
    await expect(
      callWithRetry(httpCaller('openai', 'k', f.fetchImpl), { ...r, model: 'gpt-4o' }, { retries: 2, sleep: noSleep }),
    ).rejects.toMatchObject({ status: 429 });
    expect(f.bodies).toHaveLength(3);
  });
});

describe('runEvaluation with a fake provider', () => {
  const agree: ModelCaller = async ({ input }) => ok(idx(input) % 2 ? 'yes' : 'no');
  const base = { site, rec, inputsSource: 'uploaded' as const, deltaMargin: 2, sleep: noSleep, baseDelayMs: 1 };

  it('50 identical outputs are inconclusive; 200 are validated (audit C-1 end to end)', async () => {
    const small = await runEvaluation({ ...base, inputs: makeInputs(50), caller: agree });
    expect(small.summary.decision).toBe('inconclusive');
    expect(small.summary.reason).toMatch(/below the minimum 183/);
    const big = await runEvaluation({ ...base, inputs: makeInputs(200), caller: agree });
    expect(big.summary.decision).toBe('validated');
    expect(big.summary.metric).toBe('agreement');
    expect(big.summary.metricDescription).toMatch(/not accuracy/);
    expect(big.summary.method).toBe('exact-binomial-noninferiority');
    expect(big.summary.nUsable).toBe(200);
    expect(big.summary.minN).toBe(183);
    expect(big.summary.ciLow).toBeCloseTo(-1.83, 2);
    expect(big.summary.warnings.join(' ')).toMatch(/AGREEMENT WITH THE CURRENT VERSION/);
  });

  it('refuses fewer than 50 inputs, including after deduplication', async () => {
    await expect(runEvaluation({ ...base, inputs: makeInputs(10), caller: agree })).rejects.toThrow(/50/);
    const dup = [...makeInputs(30), ...makeInputs(30)];
    await expect(runEvaluation({ ...base, inputs: dup, caller: agree })).rejects.toThrow(/50/);
  });

  it('pins temperature 0 and a seed on every request, records them, and supports a configured temperature', async () => {
    const seen: ModelRequest[] = [];
    const caller: ModelCaller = async req => {
      seen.push(req);
      return agree(req);
    };
    const r = await runEvaluation({ ...base, inputs: makeInputs(50), caller, seed: 11 });
    expect(seen).toHaveLength(100);
    expect(seen.every(q => q.temperature === 0 && q.seed === 11)).toBe(true);
    expect(r.summary.temperature).toBe(0);
    expect(r.summary.seed).toBe(11);
    seen.length = 0;
    const r2 = await runEvaluation({ ...base, inputs: makeInputs(50), caller, temperature: 0.2 });
    expect(seen.every(q => q.temperature === 0.2)).toBe(true);
    expect(r2.summary.temperature).toBe(0.2);
  });

  it('repeats: runs each input several times and averages per input', async () => {
    let n = 0;
    const caller: ModelCaller = async req => {
      n++;
      return agree(req);
    };
    const r = await runEvaluation({ ...base, inputs: makeInputs(50), caller, repeats: 3 });
    expect(n).toBe(50 * 2 * 3);
    expect(r.summary.repeats).toBe(3);
    expect(r.rows[0].repeatsUsed).toBe(3);
    expect(r.summary.nUsable).toBe(50);
  });

  it('counts timeouts and provider errors, and a high failure rate blocks validation', async () => {
    const caller: ModelCaller = async req => {
      const i = idx(req.input);
      if (req.model === 'gpt-4o-mini' && i % 10 === 0) throw new ProviderError('timed out', null, 'timeout');
      if (req.model === 'gpt-4o-mini' && i % 10 === 1) throw new ProviderError('bad request', 400, 'http');
      return agree(req);
    };
    const r = await runEvaluation({ ...base, inputs: makeInputs(200), caller, retries: 0 });
    expect(r.summary.nTimeouts).toBe(20);
    expect(r.summary.nProviderErrors).toBe(20);
    expect(r.summary.nUsable).toBe(160);
    expect(r.summary.errorRate).toBeCloseTo(0.2);
    expect(r.summary.decision).toBe('inconclusive');
    expect(r.summary.reason).toMatch(/failed or timed out/);
  });

  it('a candidate that disagrees often is failed, with redacted truncated examples (max 5)', async () => {
    const secret = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const inputs = makeInputs(200).map((x, i) => (i === 0 ? { input: `${x.input} key=${secret} ${'z'.repeat(1000)}` } : x));
    const caller: ModelCaller = async req => (req.model === 'gpt-4o-mini' && idx(req.input) % 4 === 0 ? ok('maybe') : agree(req));
    const r = await runEvaluation({ ...base, inputs, caller });
    expect(r.summary.decision).toBe('failed');
    expect(r.examples.length).toBeGreaterThan(0);
    expect(r.examples.length).toBeLessThanOrEqual(5);
    for (const e of r.examples) {
      expect(e.input.length).toBeLessThanOrEqual(400);
      expect(e.input).not.toContain(secret);
    }
    // Rows carry only numbers, never text.
    expect(Object.values(r.rows[0]).every(v => typeof v === 'number' || typeof v === 'object')).toBe(true);
    expect(JSON.stringify(r.rows)).not.toContain('ticket');
  });

  it('aggregates measured latency, tokens and cost per call (measured, from the provider usage)', async () => {
    const caller: ModelCaller = async req => ok(idx(req.input) % 2 ? 'yes' : 'no', req.model === 'gpt-4o' ? 100 : 40);
    const r = await runEvaluation({ ...base, inputs: makeInputs(50), caller });
    expect(r.summary.latencyMs).toEqual({ baselineP50: 100, baselineP95: 100, candidateP50: 40, candidateP95: 40 });
    const b = costPerCall('gpt-4o', 260, 1) ?? 0;
    const c = costPerCall('gpt-4o-mini', 260, 1) ?? 0;
    expect(r.summary.costUsd.baselinePerCall).toBeCloseTo(b, 12);
    expect(r.summary.costUsd.candidatePerCall).toBeCloseTo(c, 12);
    expect(r.summary.costUsd.evaluationTotal).toBeCloseTo(50 * (b + c), 10);
    expect(r.rows[0].baselineTokens).toEqual({ input: 260, output: 1 });
  });

  it('measures latency with the injected clock when the transport does not report it', async () => {
    let t = 0;
    const caller: ModelCaller = async req => {
      t += 5;
      return agree(req);
    };
    const r = await runEvaluation({ ...base, inputs: makeInputs(50), caller, concurrency: 1, now: () => t });
    expect(r.summary.latencyMs.baselineP50).toBeGreaterThan(0);
  });

  it('aborts through the AbortSignal', async () => {
    const ctl = new AbortController();
    let calls = 0;
    const caller: ModelCaller = async req => {
      if (++calls === 5) ctl.abort();
      return agree(req);
    };
    await expect(runEvaluation({ ...base, inputs: makeInputs(200), caller, signal: ctl.signal, concurrency: 2 })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(calls).toBeLessThan(40);
  });

  it('cost ceiling: refuses when the estimate exceeds what the user confirmed', async () => {
    await expect(runEvaluation({ ...base, inputs: makeInputs(200), caller: agree, confirmedCostUsd: 0.0001 })).rejects.toThrow(
      /Confirm the new estimate/,
    );
    const r = await runEvaluation({ ...base, inputs: makeInputs(50), caller: agree, confirmedCostUsd: 1 });
    expect(r.summary.nUsable).toBe(50);
  });

  it('synthetic inputs carry the same-family warning and the source', async () => {
    const r = await runEvaluation({ ...base, inputsSource: 'synthetic', inputs: makeInputs(50), caller: agree });
    expect(r.summary.inputsSource).toBe('synthetic');
    expect(r.summary.warnings.join(' ')).toMatch(/same family.*easier than production/);
  });

  it('labels switch classification to accuracy', async () => {
    const inputs = makeInputs(50).map(x => ({ ...x, label: idx(x.input) % 2 ? 'yes' : 'no' }));
    const caller: ModelCaller = async req => (req.model === 'gpt-4o' ? agree(req) : ok(idx(req.input) % 2 ? 'yes' : 'no'));
    const r = await runEvaluation({ ...base, inputs, caller });
    expect(r.summary.metric).toBe('accuracy');
    expect(r.summary.baselineMean).toBe(100);
  });

  it('structured outputs use the continuous field-match metric', async () => {
    const caller: ModelCaller = async req => ok(req.model === 'gpt-4o' ? `{"a":${idx(req.input)},"b":1}` : `{"a":${idx(req.input)},"b":2}`);
    const r = await runEvaluation({ ...base, inputs: makeInputs(60), caller });
    expect(r.summary.metric).toBe('structured-field-match');
    expect(r.summary.meanDiff).toBeCloseTo(-50);
    expect(r.summary.binary).toBe(false);
    expect(r.summary.decision).toBe('failed');
  });

  it('toLegacyReport maps to the old ValidationReport and only validated passes', async () => {
    const small = await runEvaluation({ ...base, inputs: makeInputs(50), caller: agree });
    const legacy = toLegacyReport(small, site, rec);
    expect(legacy.passed).toBe(false);
    expect(legacy.n).toBe(50);
    expect(legacy.decision).toBe('inconclusive');
    expect(legacy.reason).toMatch(/183/);
    expect(legacy.assumedMonthlyCalls).toBe(site.callsPerMonth);
    expect(legacy.volumeSource).toBe(site.callsSource);
    expect(legacy.ci[0]).toBeCloseTo(small.summary.ciLow);
    const big = await runEvaluation({ ...base, inputs: makeInputs(200), caller: agree });
    const l2 = toLegacyReport(big, site, rec);
    expect(l2.passed).toBe(true);
    expect(l2.decision).toBe('validated');
    expect(l2.monthlySaving).toBeCloseTo(((costPerCall('gpt-4o', 260, 1) ?? 0) - (costPerCall('gpt-4o-mini', 260, 1) ?? 0)) * 100_000, 6);
  });
});

describe('free text with a judge model', () => {
  it('judges every pair twice with swapped positions and reports consistency and a bias warning', async () => {
    const caller: ModelCaller = async req => ok(`Here is a longer free text answer for ${req.input} with several words in it`);
    const prompts: string[] = [];
    // A judge that always prefers the first-listed answer: pure position bias.
    const judge = {
      available: true,
      modelFor: () => 'judge',
      complete: async (r: { user: string }) => {
        prompts.push(r.user);
        return { text: '{"better":"A"}', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const r = await runEvaluation({
      site,
      rec,
      inputs: makeInputs(50),
      inputsSource: 'uploaded',
      caller,
      deltaMargin: 2,
      judge,
      sleep: noSleep,
    });
    expect(r.summary.metric).toBe('judge-winrate');
    expect(prompts).toHaveLength(100);
    expect(r.summary.judge?.consistencyRate).toBe(0);
    expect(r.summary.judge?.firstPositionShare).toBe(1);
    expect(r.summary.warnings.join(' ')).toMatch(/Position bias/);
    expect(r.summary.meanDiff).toBe(0); // the biased judge splits every pair, so the candidate is neither better nor worse
    expect(r.summary.decision).toBe('inconclusive');
  });
});

describe('ledger arithmetic (audit C-2)', () => {
  const summary = { decision: 'validated' as const, costUsd: { baselinePerCall: 0.001, candidatePerCall: 0.0004, evaluationTotal: 1 } };
  it('keeps the measured per-call saving separate from the assumed volume and its provenance', () => {
    const e = ledgerEntryFrom(summary, { callsPerMonth: 10_000, callsSource: 'default' });
    expect(e.perCallSavingUsd).toBeCloseTo(0.0006, 12);
    expect(e.assumedMonthlyCalls).toBe(10_000);
    expect(e.volumeSource).toBe('default');
    expect(e.monthlyIfVolumeHolds).toBeCloseTo(6, 9);
    expect(e.qualityValidated).toBe(true);
  });
  it('does not call an inconclusive saving validated, and keeps negative savings negative', () => {
    const e = ledgerEntryFrom(
      { decision: 'inconclusive', costUsd: { baselinePerCall: 0.001, candidatePerCall: 0.002, evaluationTotal: 1 } },
      { callsPerMonth: 1000, callsSource: 'usage' },
    );
    expect(e.qualityValidated).toBe(false);
    expect(e.volumeSource).toBe('usage');
    expect(e.monthlyIfVolumeHolds).toBeCloseTo(-1, 9);
  });
});
