import { describe, expect, it } from 'vitest';
import { recommend, redundantPairs, withExplanation } from '../../server/engine/tokenwise/analyzers';
import type { CostRecommendation } from '../../server/engine/tokenwise/types';
import { detect, makeSite } from './helpers';

const prompt = (tokens: number, text = 'x') => ({ text, tokens, tokensEstimated: true, source: 'inline', static: true });
const kinds = (recs: CostRecommendation[]) => recs.map(r => r.kind);
const none = () => undefined;

describe('every recommendation explains itself and stays an estimate', () => {
  it('carries problem, proposal, range, assumptions, risk, confidence, evaluation requirement and a diff', () => {
    const s = makeSite({
      outputTokens: 20,
      inputTokens: 350,
      facts: { classifyTask: true },
    });
    const [r] = recommend([s], [], none).filter(x => x.kind === 'model-fit');
    expect(r.status).toBe('unvalidated');
    const e = r.explanation;
    expect(e.problem).toContain('short, label-like');
    expect(e.proposal).toContain('gpt-4o-mini');
    expect(e.savingRange?.provenance).toBe('estimated');
    expect(e.savingRange?.unit).toBe('USD/month');
    expect(e.savingRange!.low).toBeLessThanOrEqual(e.savingRange!.high);
    expect(e.assumptions.map(a => a.label)).toEqual(
      expect.arrayContaining(['Requests per month', 'User-content tokens per call', 'Candidate model']),
    );
    expect(e.assumptions.find(a => a.label === 'Requests per month')).toMatchObject({ value: 10_000, basis: 'assumed' });
    expect(e.qualityRisk.level).toBe('medium');
    expect(e.confidence.reason.length).toBeGreaterThan(10);
    expect(e.evaluationRequirement).toMatch(/non-inferiority/);
    expect(e.evaluationRequirement).toMatch(/estimate/);
    expect(e.suggestedDiff).toEqual(r.change);
    // the headline fields mirror the explanation
    expect(r.saving).toEqual({ low: e.savingRange!.low, high: e.savingRange!.high });
  });

  it('never emits anything but unvalidated, across every analyzer', async () => {
    const sites = [
      makeSite({ id: 'a#1', fn: 'a', outputTokens: 20, facts: { classifyTask: true, parsesJson: true, historyPassed: true } }),
      makeSite({ id: 'a#2', fn: 'b', inLoop: true, outputTokens: 400, facts: { difficultySignal: true } }),
      makeSite({
        id: 'a#3',
        fn: 'c',
        provider: 'Anthropic',
        api: 'messages',
        model: 'claude-sonnet-4',
        systemPrompt: prompt(2000, 'Always be kind. Always be kind to every customer you meet. '.repeat(40)),
        inputTokens: 2250,
      }),
    ];
    const recs = recommend(sites, redundantPairs(sites), none);
    expect(recs.length).toBeGreaterThan(5);
    expect(recs.every(r => r.status === 'unvalidated')).toBe(true);
    expect(recs.every(r => r.explanation.evaluationRequirement.length > 20)).toBe(true);
    expect(recs.every(r => r.explanation.assumptions.length >= 3)).toBe(true);
    expect(recs.every(r => r.explanation.savingRange === null || r.explanation.savingRange.provenance === 'estimated')).toBe(true);
    expect(JSON.stringify(recs)).not.toMatch(/"status":"(proven|validated)"/);
  });

  it('keeps ids unique and the kinds the UI knows plus the two new ones', () => {
    const s = makeSite({ outputTokens: 20, facts: { classifyTask: true, parsesJson: true, difficultySignal: true } });
    const recs = recommend([s], [], none);
    expect(new Set(recs.map(r => r.id)).size).toBe(recs.length);
    expect(kinds(recs)).toContain('structured-output');
  });
});

describe('model-fit numbers (hand-computed)', () => {
  it('gpt-4o -> gpt-4o-mini on 350 in / 20 out at 10,000 calls', () => {
    // current: (350 x 2.5 + 20 x 10) / 1e6 = 0.001075
    // high (same tokens on mini): (350 x 0.15 + 20 x 0.6) / 1e6 = 0.0000645 -> (0.001075 - 0.0000645) x 1e4 = 10.105
    // low (+20% in, +50% out): (420 x 0.15 + 30 x 0.6) / 1e6 = 0.000081 -> (0.001075 - 0.000081) x 1e4 = 9.94
    const s = makeSite({ inputTokens: 350, outputTokens: 20, facts: { classifyTask: true } });
    const r = recommend([s], [], none).find(x => x.kind === 'model-fit')!;
    expect(r.saving!.high).toBeCloseTo(10.105, 6);
    expect(r.saving!.low).toBeCloseTo(9.94, 6);
  });

  it('does not recommend swapping an embedding model', () => {
    const s = makeSite({
      api: 'embeddings',
      model: 'text-embedding-3-large',
      outputTokens: 0,
      facts: { inputBasis: { systemPromptTokens: 0, userTokensAssumed: 300, kind: 'embedding' } },
    });
    expect(kinds(recommend([s], [], none))).not.toContain('model-fit');
  });

  it('lowers confidence one level, and says why, when the price is unverified', () => {
    const verified = recommend([makeSite({ outputTokens: 20, facts: { classifyTask: true } })], [], none).find(
      x => x.kind === 'model-fit',
    )!;
    const typed = recommend([makeSite({ model: 'gpt-3.5-turbo', outputTokens: 20, facts: { classifyTask: true } })], [], none).find(
      x => x.kind === 'model-fit',
    )!;
    expect(verified.explanation.confidence.level).toBe('medium');
    expect(typed.explanation.confidence.level).toBe('low');
    expect(typed.explanation.confidence.reason).toMatch(/not verified/);
    expect(typed.explanation.assumptions.find(a => a.label.startsWith('List price'))?.value).toMatch(/unverified/);
  });
});

describe('prompt-caching numbers and assumptions (hand-computed)', () => {
  it('claude-sonnet-4, 2,000-token static prompt: 33.30 to 50.55 USD/month over a 70% to 95% hit-rate band', () => {
    // per call saving(h) = 2000 x (3 - h x 0.3 - (1 - h) x 3.75) / 1e6
    //   h = 0.70 -> 2000 x 1.665  / 1e6 = 0.00333   -> x 1e4 = 33.30
    //   h = 0.95 -> 2000 x 2.5275 / 1e6 = 0.005055  -> x 1e4 = 50.55
    const s = makeSite({ provider: 'Anthropic', api: 'messages', model: 'claude-sonnet-4', systemPrompt: prompt(2000), inputTokens: 2250 });
    const r = recommend([s], [], none).find(x => x.kind === 'prompt-caching')!;
    expect(r.saving!.low).toBeCloseTo(33.3, 6);
    expect(r.saving!.high).toBeCloseTo(50.55, 6);
    const hit = r.explanation.assumptions.find(a => a.label === 'Cache hit rate');
    expect(hit).toMatchObject({ value: '70% to 95% of calls', basis: 'assumed' });
    expect(r.replayable).toBe(false);
    expect(r.explanation.evaluationRequirement).toMatch(/cache_read_input_tokens/);
  });

  it('is not proposed when the code already marks the prompt cacheable, or for OpenAI (automatic)', () => {
    const base = { provider: 'Anthropic', api: 'messages', model: 'claude-sonnet-4', systemPrompt: prompt(2000), inputTokens: 2250 };
    expect(kinds(recommend([makeSite({ ...base, facts: { cacheConfigured: true } })], [], none))).not.toContain('prompt-caching');
    expect(kinds(recommend([makeSite({ ...base, provider: 'OpenAI', model: 'gpt-4o' })], [], none))).not.toContain('prompt-caching');
  });
});

describe('model-routing: only when the code shows mixed easy/hard tasks', () => {
  it('is emitted with the routing assumptions when the code branches on difficulty', () => {
    // gpt-4o: (250 x 2.5 + 400 x 10) / 1e6 = 0.004625 ; mini: (250 x 0.15 + 400 x 0.6) / 1e6 = 0.0002775
    // per routed call = 0.004625 - (0.0002775 + 0.2 x 0.004625) = 0.0034225 ; x 0.3 x 1e4 = 10.2675 ; x 0.6 x 1e4 = 20.535
    const s = makeSite({ facts: { difficultySignal: true } });
    const r = recommend([s], [], none).find(x => x.kind === 'model-routing')!;
    expect(r.saving!.low).toBeCloseTo(10.2675, 6);
    expect(r.saving!.high).toBeCloseTo(20.535, 6);
    expect(r.explanation.confidence.level).toBe('low');
    expect(r.explanation.qualityRisk.level).toBe('high');
    expect(r.explanation.assumptions.map(a => a.label)).toEqual(
      expect.arrayContaining(['Share of requests routed to the cheap model', 'Share of routed requests escalated (paid twice)']),
    );
    expect(r.explanation.evaluationRequirement).toMatch(/escalation rate/);
    expect(r.status).toBe('unvalidated');
  });

  it('is not emitted at all without that evidence, nor for label-style tasks (model-fit covers them)', () => {
    expect(kinds(recommend([makeSite()], [], none))).not.toContain('model-routing');
    expect(
      kinds(recommend([makeSite({ facts: { difficultySignal: true, classifyTask: true }, outputTokens: 20 })], [], none)),
    ).not.toContain('model-routing');
  });

  it('is detected from real source: a function that branches on complexity', async () => {
    const [s] = await detect({
      'src/a.ts': `import OpenAI from 'openai';
const c = new OpenAI();
export async function answer(q: string, isComplex: boolean) {
  return c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: q }] });
}`,
    });
    expect(s.facts.difficultySignal).toBe(true);
    expect(kinds(recommend([s], [], none))).toContain('model-routing');
    const [plain] = await detect({
      'src/b.ts': `import OpenAI from 'openai';
const c = new OpenAI();
export async function answer(q: string) {
  return c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: q }] });
}`,
    });
    expect(kinds(recommend([plain], [], none))).not.toContain('model-routing');
  });
});

describe('structured-output', () => {
  const src = (extra: string) => `import OpenAI from 'openai';
const c = new OpenAI();
export async function go(q: string) {
  const r = await c.chat.completions.create({ model: 'gpt-4o', ${extra} messages: [{ role: 'user', content: q }] });
  return JSON.parse(r.choices[0].message.content ?? '{}');
}`;
  it('is recommended when the code JSON.parses model text without a schema', async () => {
    const [s] = await detect({ 'src/a.ts': src('') });
    const r = recommend([s], [], none).find(x => x.kind === 'structured-output')!;
    expect(r).toBeTruthy();
    expect(r.saving).toBeNull();
    expect(r.change.add.join('\n')).toContain('response_format');
    expect(r.status).toBe('unvalidated');
  });
  it('is not recommended when a schema is already requested', async () => {
    const [s] = await detect({ 'src/a.ts': src("response_format: { type: 'json_schema', json_schema: {} },") });
    expect(kinds(recommend([s], [], none))).not.toContain('structured-output');
  });
});

describe('redundant, context, bloat and the old fixtures still behave', () => {
  it('pairs sites with the same user input and a similar prompt, using only the stored signature', () => {
    const p = prompt(60, 'Classify the ticket into billing, shipping or other and answer with only the label.');
    const a = makeSite({ id: 'f#a', fn: 'a', systemPrompt: p, facts: { userContentSig: 'abc123' } });
    const b = makeSite({
      id: 'f#b',
      fn: 'b',
      systemPrompt: { ...p, text: 'Classify the ticket by topic: billing, shipping, other. Reply with only the label.' },
      facts: { userContentSig: 'abc123' },
    });
    expect(redundantPairs([a, b])).toHaveLength(1);
    expect(redundantPairs([a, makeSite({ ...b, facts: { userContentSig: 'zzz999' } })])).toHaveLength(0);
  });

  it('keeps working on analyses stored before v2 that still carry argsText', () => {
    const legacy = {
      ...makeSite({ outputTokens: 20, inputTokens: 350 }),
      facts: undefined,
      argsText: '{ messages: [{ role: "system", content: "Reply with only yes or no" }] }',
    };
    expect(kinds(recommend([legacy as never], [], none))).toContain('model-fit');
  });

  it('wraps recommendations made elsewhere (the optimiser route) without inventing validation', () => {
    const w = withExplanation({
      id: 'R9',
      siteId: 's',
      kind: 'prompt-bloat',
      title: 't',
      detail: 'd',
      saving: { low: 1, high: 2 },
      qualityRisk: 'medium',
      status: 'unvalidated',
      change: { del: [], add: [] },
      replayable: true,
    });
    expect(w.explanation.confidence.level).toBe('low');
    expect(w.explanation.savingRange).toMatchObject({ low: 1, high: 2, provenance: 'estimated' });
    expect(w.status).toBe('unvalidated');
  });

  it('proposes diffs only: the analyzers take file text as input and have no way to write it', () => {
    const s = makeSite({ outputTokens: 20, facts: { classifyTask: true }, lines: [1, 2] });
    const r = recommend([s], [], p => (p === s.file ? 'const x = {\n  model: "gpt-4o",\n};' : undefined)).find(
      x => x.kind === 'model-fit',
    )!;
    expect(r.change.del[0]).toContain('gpt-4o');
    expect(r.change.add[0]).toContain('gpt-4o-mini');
  });
});
