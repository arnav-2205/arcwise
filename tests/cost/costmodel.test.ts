import { describe, expect, it } from 'vitest';
import { cachingOf, describeCost, siteCostPerCall, siteMonthlyCost } from '../../server/engine/tokenwise/costmodel';
import { computeFlags } from '../../server/engine/tokenwise/analyzers';
import { makeSite } from './helpers';

describe('cost model: worked example (this is the example in the docs)', () => {
  // gpt-4o, 1,000-token static system prompt + 250 assumed user tokens = 1,250 input; 400 heuristic output; 10,000 requests.
  // per call  = (1250 x 2.5 + 400 x 10) / 1e6 = (3125 + 4000) / 1e6 = 0.007125 USD
  // per month = 0.007125 x 10,000 = 71.25 USD
  const site = makeSite({
    systemPrompt: { text: 'x', tokens: 1000, tokensEstimated: true, source: 'inline', static: true },
    inputTokens: 1250,
    outputTokens: 400,
    facts: { inputBasis: { systemPromptTokens: 1000, userTokensAssumed: 250, kind: 'chat' } },
  });

  it('computes 0.007125 per call and 71.25 per month', () => {
    expect(siteCostPerCall(site)).toBeCloseTo(0.007125, 9);
    expect(siteMonthlyCost(site)).toBeCloseTo(71.25, 6);
  });

  it('labels every number as estimated or assumed, with the parts of the input', () => {
    const m = describeCost(site);
    expect(m.perCallUsd).toBeCloseTo(0.007125, 9);
    expect(m.monthlyUsd).toBeCloseTo(71.25, 6);
    expect(m.inputTokens).toMatchObject({ value: 1250, provenance: 'estimated' });
    expect(m.inputTokens.parts).toEqual([
      { label: 'static system prompt', tokens: 1000, basis: 'from-code' },
      { label: 'user content (assumed)', tokens: 250, basis: 'assumed' },
    ]);
    expect(m.outputTokens).toMatchObject({ value: 400, provenance: 'estimated' });
    expect(m.outputTokens.basis).toContain('heuristic');
    expect(m.requestsPerMonth).toEqual({ value: 10_000, provenance: 'assumed' });
    expect(m.monthlyProvenance).toBe('estimated');
    expect(m.priceStatus).toBe('verified');
  });

  it('marks volume as user-set or measured, and the monthly figure measured only when both tokens and volume are', () => {
    expect(describeCost({ ...site, callsSource: 'user' }).requestsPerMonth.provenance).toBe('user');
    const volumeOnly = describeCost({ ...site, callsSource: 'usage' });
    expect(volumeOnly.requestsPerMonth.provenance).toBe('measured');
    expect(volumeOnly.monthlyProvenance).toBe('estimated'); // tokens are still estimates
    const both = describeCost({ ...site, callsSource: 'usage', outputTokensSource: 'usage' });
    expect(both.monthlyProvenance).toBe('measured');
    expect(both.inputTokens.provenance).toBe('measured');
    expect(both.inputTokens.parts).toEqual([{ label: 'average input tokens from the usage import', tokens: 1250, basis: 'measured' }]);
  });

  it('uses the max_tokens cap when it is below the heuristic, and says so', () => {
    const capped = makeSite({ maxTokens: 20, outputTokens: 20, facts: { outputBasis: 'max-tokens-cap' } });
    expect(describeCost(capped).outputTokens.basis).toContain('max_tokens cap');
  });
});

describe('cost model: cached-token pricing where the code shows caching', () => {
  // claude-sonnet-4: in 3, cached 0.3, write 3.75, out 15. 2,000 static prompt tokens + 250 user = 2,250 input; 400 output.
  // assumed hit rate 0.8 -> 1,600 cached, 400 written, 250 fresh.
  // per call = (250 x 3 + 1600 x 0.3 + 400 x 3.75 + 400 x 15) / 1e6 = (750 + 480 + 1500 + 6000) / 1e6 = 0.00873
  const prompt = { text: 'x', tokens: 2000, tokensEstimated: true, source: 'inline', static: true };
  const base = {
    provider: 'Anthropic',
    api: 'messages',
    model: 'claude-sonnet-4',
    systemPrompt: prompt,
    inputTokens: 2250,
    outputTokens: 400,
  };

  it('prices an explicitly cached prompt at the expected cache mix', () => {
    const cached = makeSite({ ...base, facts: { cacheConfigured: true } });
    const c = cachingOf(cached)!;
    expect(c.cachedTokens).toBeCloseTo(1600, 6);
    expect(c.writtenTokens).toBeCloseTo(400, 6);
    expect(c).toMatchObject({ hitRate: 0.8, provenance: 'assumed' });
    expect(siteCostPerCall(cached)).toBeCloseTo(0.00873, 9);
    expect(describeCost(cached).caching).not.toBeNull();
  });

  it('does not apply caching when the code does not show it, or the prompt is too short, or tokens are measured', () => {
    expect(cachingOf(makeSite({ ...base }))).toBeNull();
    expect(cachingOf(makeSite({ ...base, systemPrompt: { ...prompt, tokens: 500 }, facts: { cacheConfigured: true } }))).toBeNull();
    expect(cachingOf(makeSite({ ...base, outputTokensSource: 'usage', facts: { cacheConfigured: true } }))).toBeNull();
  });
});

describe('cost model: unknown models', () => {
  it('has a null cost and a stated reason, not zero', () => {
    const s = makeSite({ model: 'my-custom-model' });
    const m = describeCost(s);
    expect(m.priceStatus).toBe('unknown');
    expect(m.monthlyUsd).toBeNull();
    expect(m.priceNote).toContain('not in the pricing registry');
    computeFlags([s], []);
    expect(s.monthlyCostUsd).toBeNull();
    expect(s.flags).toContain('Price unknown');
  });

  it('flags an unverified price instead of presenting it as authoritative', () => {
    const s = makeSite({ model: 'gpt-3.5-turbo' });
    computeFlags([s], []);
    expect(s.flags).toContain('Price unverified');
    expect(s.monthlyCostUsd).not.toBeNull();
    expect(describeCost(s).priceStatus).toBe('unverified');
    expect(describeCost(s).priceNote).toMatch(/not verified/);
  });
});
