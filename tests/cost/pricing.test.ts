import { describe, expect, it } from 'vitest';
import {
  costPerCall,
  createPriceBook,
  lookupPrice,
  monthlyCost,
  monthlyCostOrNull,
  parsePricingRegistry,
  pricingAsOf,
  pricingReport,
  pricingStatus,
  PricingEntrySchema,
  priceFor,
  priceStatus,
  REGISTRY,
  stalePrices,
  totalMonthlyCost,
  unverifiedPrices,
  type PricingEntry,
} from '../../server/engine/tokenwise/pricing';

const entry = (over: Partial<PricingEntry> = {}): PricingEntry =>
  PricingEntrySchema.parse({
    id: 'm1',
    aliases: [],
    provider: 'P',
    currency: 'USD',
    inputPerMTok: 1,
    outputPerMTok: 2,
    effectiveDate: '2026-12-09',
    source: 'https://example.com/pricing',
    verification: 'unverified',
    ...over,
  });

describe('registry schema', () => {
  it('accepts the shipped registry', () => {
    expect(REGISTRY.models.length).toBeGreaterThan(20);
    expect(REGISTRY.models.every(m => m.currency === 'USD')).toBe(true);
  });

  it('rejects an official-fetched entry without a verification date', () => {
    expect(() => entry({ verification: 'official-fetched' })).toThrow(/verifiedAt/);
  });

  it('rejects an unverified entry that claims a verification date', () => {
    expect(() => entry({ verification: 'unverified', verifiedAt: '2026-12-09' })).toThrow(/must not claim/);
  });

  it('rejects negative, non-finite and non-numeric prices', () => {
    expect(() => entry({ inputPerMTok: -1 })).toThrow();
    expect(() => entry({ outputPerMTok: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => entry({ inputPerMTok: '2' as unknown as number })).toThrow();
  });

  it('rejects a cached price above the input price', () => {
    expect(() => entry({ cachedInputPerMTok: 5 })).toThrow(/cached input price/);
  });

  it('rejects non-USD currency, bad dates, bad urls and unknown fields', () => {
    expect(() => entry({ currency: 'EUR' as unknown as 'USD' })).toThrow();
    expect(() => entry({ effectiveDate: '09/12/2026' })).toThrow(/ISO date/);
    expect(() => entry({ source: 'not a url' })).toThrow();
    expect(() => PricingEntrySchema.parse({ ...entry(), surprise: 1 })).toThrow();
  });

  it('rejects duplicate ids, alias collisions and dangling cheaper alternatives', () => {
    const base = { schemaVersion: 1, models: [entry({ id: 'a' }), entry({ id: 'b' })] };
    expect(() => parsePricingRegistry(base)).not.toThrow();
    expect(() => parsePricingRegistry({ ...base, models: [entry({ id: 'a' }), entry({ id: 'a' })] })).toThrow(/duplicate id/);
    expect(() =>
      parsePricingRegistry({ ...base, models: [entry({ id: 'a', aliases: ['x'] }), entry({ id: 'b', aliases: ['x'] })] }),
    ).toThrow(/claimed by both/);
    expect(() => parsePricingRegistry({ ...base, models: [entry({ id: 'a' }), entry({ id: 'b', aliases: ['a'] })] })).toThrow(
      /claimed by both/,
    );
    expect(() => parsePricingRegistry({ ...base, models: [entry({ id: 'a', cheaperAlternative: 'ghost' })] })).toThrow(
      /unknown model.*ghost/,
    );
  });

  it('every entry is either read from an official page on a recorded date or labelled unverified', () => {
    for (const m of REGISTRY.models) {
      if (m.verification === 'official-fetched') expect(m.verifiedAt, m.id).toBe('2026-12-09');
      else expect(m.verifiedAt, m.id).toBeUndefined();
    }
    expect(unverifiedPrices().length).toBeGreaterThan(0);
  });
});

describe('model id resolution', () => {
  const cases: [string, string | null][] = [
    ['gpt-4o', 'gpt-4o'],
    ['GPT-4o', 'gpt-4o'],
    ['gpt-4o-2024-08-06', 'gpt-4o'],
    ['gpt-4o-mini-2024-07-18', 'gpt-4o-mini'],
    ['openai/gpt-4o-mini', 'gpt-4o-mini'],
    ['models/gemini-2.5-flash-lite', 'gemini-2.5-flash-lite'],
    ['claude-sonnet-4-20250514', 'claude-sonnet-4'],
    ['anthropic/claude-sonnet-4.5:free', 'claude-sonnet-4-5'],
    ['claude-3.5-sonnet', 'claude-3-5-sonnet'],
    ['claude-3-5-sonnet-latest', 'claude-3-5-sonnet'],
    ['claude-opus-4-1', 'claude-opus-4'], // registered alias
    ['claude-opus-4-1-20250805', 'claude-opus-4'], // alias plus date suffix
    // No prefix guessing: a different, pricier model must not take a neighbour's price.
    ['gpt-5.4-pro', null],
    ['gpt-4o-audio-preview', null],
    ['my-custom-model', null],
    ['dynamic', null],
    ['', null],
  ];
  for (const [input, id] of cases) {
    it(`${JSON.stringify(input)} -> ${id}`, () => {
      expect(priceFor(input)?.id ?? null).toBe(id);
    });
  }

  it('returns null with a reason when two entries could match (ambiguous)', () => {
    const book = createPriceBook([entry({ id: 'alpha', aliases: ['fast'] }), entry({ id: 'beta', aliases: ['fast'] })]);
    const r = book.lookup('fast');
    expect(r.status).toBe('ambiguous');
    if (r.status === 'ambiguous') {
      expect(r.candidates.sort()).toEqual(['alpha', 'beta']);
      expect(r.reason).toMatch(/alpha, beta|beta, alpha/);
    }
    expect(book.priceFor('fast')).toBeNull();
    expect(book.costPerCall('fast', 1000, 1000)).toBeNull();
  });

  it('explains why an unknown model has no price', () => {
    const r = lookupPrice('my-custom-model');
    expect(r.status).toBe('unknown');
    if (r.status !== 'ok') expect(r.reason).toContain('my-custom-model');
  });
});

describe('cost formulas (hand-computed)', () => {
  it('gpt-4o: (1250 x 2.5 + 400 x 10) / 1e6 = 0.007125 per call, 71.25 for 10,000 calls', () => {
    expect(costPerCall('gpt-4o', 1250, 400)).toBeCloseTo(0.007125, 9);
    expect(monthlyCost('gpt-4o', 10_000, 1250, 400)).toBeCloseTo(71.25, 6);
  });

  it('bills cached tokens at the cached price and never more cached than input', () => {
    // gpt-4o cached 1.25: 600 fresh x 2.5 + 400 cached x 1.25 + 100 out x 10 = 1500 + 500 + 1000 = 3000 -> 0.003
    expect(costPerCall('gpt-4o', 1000, 100, 400)).toBeCloseTo(0.003, 9);
    expect(costPerCall('gpt-4o', 1000, 0, 5000)).toBeCloseTo((1000 * 1.25) / 1e6, 9);
  });

  it('bills cache writes at the write price (claude-sonnet-4: 3.75)', () => {
    // 100 fresh x 3 + 400 cached x 0.3 + 500 written x 3.75 + 50 out x 15 = 300 + 120 + 1875 + 750 = 3045
    expect(costPerCall('claude-sonnet-4', 1000, 50, 400, { cacheWriteTokens: 500 })).toBeCloseTo(0.003045, 9);
  });

  it('applies the batch prices and scales cache reads by the batch ratio', () => {
    // claude-sonnet-4 batch: in 1.5, out 7.5; cache read 0.3 x (1.5/3) = 0.15
    expect(costPerCall('claude-sonnet-4', 1_000_000, 1_000_000, 0, { batch: true })).toBeCloseTo(1.5 + 7.5, 9);
    expect(costPerCall('claude-sonnet-4', 1_000_000, 0, 1_000_000, { batch: true })).toBeCloseTo(0.15, 9);
  });

  it('falls back to the input price when a model lists no cached price', () => {
    const book = createPriceBook([entry({ id: 'plain', inputPerMTok: 2, outputPerMTok: 4 })]);
    expect(book.costPerCall('plain', 1_000_000, 0, 1_000_000)).toBeCloseTo(2, 9);
  });

  it('returns null, not zero, for an unknown model', () => {
    expect(costPerCall('nope', 1000, 1000)).toBeNull();
    expect(monthlyCostOrNull('nope', 10, 1000, 1000)).toBeNull();
  });

  it('keeps the legacy export contract: priceFor().price carries input/output/cachedInput/batch*', () => {
    const p = priceFor('gpt-4o');
    expect(p?.price).toMatchObject({ input: 2.5, output: 10, cachedInput: 1.25, batchInput: 1.25, batchOutput: 5, cheaper: 'gpt-4o-mini' });
  });
});

describe('unknown models in totals', () => {
  it('excludes unpriced models from the total and reports them with a reason', () => {
    const t = totalMonthlyCost([
      { model: 'gpt-4o', calls: 1000, inputTokens: 1000, outputTokens: 100 },
      { model: 'my-custom-model', calls: 5000, inputTokens: 1000, outputTokens: 100 },
      { model: 'dynamic', calls: 5000, inputTokens: 1000, outputTokens: 100 },
    ]);
    expect(t.totalUsd).toBeCloseTo((1000 * (1000 * 2.5 + 100 * 10)) / 1e6, 9);
    expect(t.includedCount).toBe(1);
    expect(t.excluded.map(e => e.model)).toEqual(['my-custom-model', 'dynamic']);
    expect(t.excluded[0].reason).toContain('not in the pricing registry');
  });
});

describe('verification status, staleness, report', () => {
  const verified = entry({ id: 'v', verification: 'official-fetched', verifiedAt: '2026-12-01' });
  const old = entry({ id: 'o', verification: 'official-fetched', verifiedAt: '2026-01-01' });
  const typed = entry({ id: 't', verification: 'unverified', effectiveDate: '2025-10-01' });

  it('pricingAsOf is the oldest VERIFIED date; unverified entries do not set it', () => {
    expect(pricingAsOf([verified, old, typed])).toBe('2026-01-01');
    expect(pricingAsOf([verified, typed])).toBe('2026-12-01');
  });

  it('pricingStatus counts unverified entries so the date is never shown alone', () => {
    const s = pricingStatus(new Date('2026-12-09'), 30, [verified, old, typed]);
    expect(s).toMatchObject({ verifiedCount: 2, unverifiedCount: 1, unverifiedIds: ['t'] });
    expect(s.staleIds.sort()).toEqual(['o', 't']);
  });

  it('stalePrices ages unverified entries from the date they were typed', () => {
    expect(stalePrices(new Date('2026-12-09'), 30, [verified, old, typed])).toHaveLength(2);
    expect(stalePrices(new Date('2025-10-02'), 30, [typed])).toHaveLength(0);
  });

  it('priceStatus distinguishes verified, unverified and unknown', () => {
    expect(priceStatus('gpt-4o')).toBe('verified');
    expect(priceStatus('gpt-3.5-turbo')).toBe('unverified');
    expect(priceStatus('nope')).toBe('unknown');
  });

  it('pricingReport carries per-model verification and a warning when anything is unverified', () => {
    const r = pricingReport(new Date('2026-12-09'), 30, [verified, old, typed]);
    expect(r.currency).toBe('USD');
    expect(r.summary).toEqual({ total: 3, verified: 2, unverified: 1, stale: 2 });
    expect(r.warning).toMatch(/1 of 3 prices were not confirmed/);
    expect(r.models.find(m => m.id === 't')).toMatchObject({ verification: 'unverified', verifiedAt: null, stale: true });
    expect(pricingReport(new Date('2026-12-09'), 30, [verified]).warning).toBeNull();
  });
});
