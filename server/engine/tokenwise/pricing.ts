// Pricing registry: a validated table of per-model list prices with provenance.
//
// Honesty model: every entry says whether its numbers were read from an official page ('official-fetched',
// with the date) or only typed from memory ('unverified'). Helpers expose that so the UI and API never
// present an unverified number as authoritative. Prices are USD; currency conversion belongs to the UI layer.
import { z } from 'zod';
import table from './pricing.json' with { type: 'json' };

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be an ISO date (YYYY-MM-DD)');
const price = z.number().finite().nonnegative();

export const PricingEntrySchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9._-]*$/, 'ids are lowercase'),
    aliases: z
      .array(
        z
          .string()
          .min(1)
          .regex(/^[a-z0-9][a-z0-9._-]*$/, 'aliases are lowercase'),
      )
      .default([]),
    provider: z.string().min(1),
    currency: z.literal('USD'),
    inputPerMTok: price,
    outputPerMTok: price,
    cachedInputPerMTok: price.optional(),
    cacheWritePerMTok: price.optional(),
    batchInputPerMTok: price.optional(),
    batchOutputPerMTok: price.optional(),
    contextWindow: z.number().int().positive().optional(),
    /** A cheaper model that is a plausible replacement for this one. A suggestion for the model-fit analyzer, not price data. */
    cheaperAlternative: z.string().optional(),
    effectiveDate: isoDate,
    source: z.string().url(),
    verification: z.enum(['official-fetched', 'unverified']),
    verifiedAt: isoDate.optional(),
    notes: z.string().optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.verification === 'official-fetched' && !e.verifiedAt) {
      ctx.addIssue({ code: 'custom', path: ['verifiedAt'], message: 'official-fetched entries must record verifiedAt' });
    }
    if (e.verification === 'unverified' && e.verifiedAt) {
      ctx.addIssue({ code: 'custom', path: ['verifiedAt'], message: 'unverified entries must not claim a verification date' });
    }
    if (e.cachedInputPerMTok !== undefined && e.cachedInputPerMTok > e.inputPerMTok) {
      ctx.addIssue({ code: 'custom', path: ['cachedInputPerMTok'], message: 'cached input price cannot exceed the input price' });
    }
  });

export type PricingEntry = z.infer<typeof PricingEntrySchema>;

export const PricingRegistrySchema = z
  .object({ schemaVersion: z.literal(1), note: z.string().optional(), models: z.array(PricingEntrySchema).min(1) })
  .strict()
  .superRefine((reg, ctx) => {
    const owner = new Map<string, string>();
    for (const [i, e] of reg.models.entries()) {
      for (const key of [e.id, ...e.aliases]) {
        const prev = owner.get(key);
        if (prev !== undefined && prev !== e.id) {
          ctx.addIssue({ code: 'custom', path: ['models', i], message: `"${key}" is claimed by both "${prev}" and "${e.id}"` });
        } else if (prev === e.id && key === e.id) {
          ctx.addIssue({ code: 'custom', path: ['models', i], message: `duplicate id "${key}"` });
        }
        owner.set(key, e.id);
      }
    }
    const ids = new Set(reg.models.map(m => m.id));
    for (const [i, e] of reg.models.entries()) {
      if (e.cheaperAlternative && !ids.has(e.cheaperAlternative)) {
        ctx.addIssue({ code: 'custom', path: ['models', i, 'cheaperAlternative'], message: `unknown model "${e.cheaperAlternative}"` });
      }
    }
  });

export type PricingRegistry = z.infer<typeof PricingRegistrySchema>;

/** Parses and validates a registry document. Throws a ZodError that names the offending entry. */
export function parsePricingRegistry(input: unknown): PricingRegistry {
  return PricingRegistrySchema.parse(input);
}

/** Legacy per-token-class view of an entry (USD per 1M tokens), kept stable for callers that read `.price.input` etc. */
export interface ModelPrice {
  provider: string;
  input: number;
  output: number;
  /** Falls back to the input price when the provider lists no cached price. */
  cachedInput: number;
  cacheWrite: number;
  batchInput: number;
  batchOutput: number;
  cheaper?: string;
  source: string;
  /** The date the numbers were verified (official-fetched) or last typed (unverified). */
  checked: string;
  verification: PricingEntry['verification'];
  currency: 'USD';
}

function toModelPrice(e: PricingEntry): ModelPrice {
  return {
    provider: e.provider,
    input: e.inputPerMTok,
    output: e.outputPerMTok,
    cachedInput: e.cachedInputPerMTok ?? e.inputPerMTok,
    cacheWrite: e.cacheWritePerMTok ?? e.inputPerMTok,
    batchInput: e.batchInputPerMTok ?? e.inputPerMTok,
    batchOutput: e.batchOutputPerMTok ?? e.outputPerMTok,
    cheaper: e.cheaperAlternative,
    source: e.source,
    checked: e.verifiedAt ?? e.effectiveDate,
    verification: e.verification,
    currency: e.currency,
  };
}

export type PriceLookup =
  | { status: 'ok'; id: string; entry: PricingEntry; price: ModelPrice }
  | { status: 'unknown'; reason: string }
  | { status: 'ambiguous'; reason: string; candidates: string[] };

export interface CostOptions {
  /** Input tokens written to the provider cache on this call (billed at the cache-write price). */
  cacheWriteTokens?: number;
  /** Bill at the batch API prices. */
  batch?: boolean;
}

export interface PricingStatus {
  /** Oldest `verifiedAt` among official-fetched entries. Falls back to the oldest effectiveDate when nothing is verified. */
  asOf: string;
  verifiedCount: number;
  unverifiedCount: number;
  unverifiedIds: string[];
  staleIds: string[];
}

export interface PricingReportModel {
  id: string;
  aliases: string[];
  provider: string;
  currency: 'USD';
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok: number | null;
  cacheWritePerMTok: number | null;
  batchInputPerMTok: number | null;
  batchOutputPerMTok: number | null;
  effectiveDate: string;
  verification: PricingEntry['verification'];
  verifiedAt: string | null;
  ageDays: number;
  stale: boolean;
  source: string;
  notes: string | null;
}

export interface PricingReport {
  currency: 'USD';
  unit: 'per 1M tokens';
  asOf: string;
  generatedAt: string;
  summary: { total: number; verified: number; unverified: number; stale: number };
  warning: string | null;
  models: PricingReportModel[];
}

const DAY_MS = 86_400_000;
const ageInDays = (date: string, today: Date): number => Math.floor((today.getTime() - new Date(date).getTime()) / DAY_MS);

/** Normalises a model id the way callers write it: prefixes, tags, case, `claude-3.5-` vs `claude-3-5-`. */
export function normaliseModelId(model: string): string {
  let m = model.trim().toLowerCase();
  m = m.replace(/^models\//, '').replace(/^(?:anthropic|bedrock)\./, '');
  m = m.replace(/^[a-z0-9-]+\//, ''); // OpenRouter / LiteLLM style provider prefix: "openai/gpt-4o"
  m = m.replace(/:(?:free|extended|beta|nitro|floor|online|thinking)$/, '').replace(/-v\d+:\d+$/, '');
  if (m.startsWith('claude')) m = m.replace(/(\d)\.(\d)/g, '$1-$2');
  return m;
}

const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export interface PriceBook {
  entries: readonly PricingEntry[];
  lookup(model: string): PriceLookup;
  priceFor(model: string): { id: string; price: ModelPrice } | null;
  costPerCall(model: string, inputTokens: number, outputTokens: number, cachedTokens?: number, opts?: CostOptions): number | null;
}

/**
 * Builds lookup and cost helpers over a list of entries. The shipped registry is validated by `parsePricingRegistry`;
 * this factory does not re-validate, so tests can build books with deliberately overlapping aliases.
 */
export function createPriceBook(entries: readonly PricingEntry[]): PriceBook {
  const byKey = new Map<string, PricingEntry[]>();
  for (const e of entries) {
    for (const key of new Set([e.id, ...e.aliases.map(a => a.toLowerCase())])) {
      const list = byKey.get(key) ?? [];
      if (!list.includes(e)) list.push(e);
      byKey.set(key, list);
    }
  }
  const found = (key: string): PricingEntry[] => byKey.get(key) ?? [];

  const lookup = (model: string): PriceLookup => {
    if (!model || model === 'dynamic') return { status: 'unknown', reason: 'The model could not be resolved statically.' };
    const m = normaliseModelId(model);
    const attempts = [m, m.replace(DATE_SUFFIX, ''), m.replace(/-latest$/, '').replace(DATE_SUFFIX, '')];
    for (const key of attempts) {
      const hits = found(key);
      if (hits.length === 1) return { status: 'ok', id: hits[0].id, entry: hits[0], price: toModelPrice(hits[0]) };
      if (hits.length > 1) {
        return {
          status: 'ambiguous',
          reason: `"${model}" matches ${hits.map(h => h.id).join(', ')}; no price is assumed.`,
          candidates: hits.map(h => h.id),
        };
      }
    }
    // No prefix guessing on purpose: "gpt-5.4-pro" must not silently take the price of "gpt-5.4".
    return { status: 'unknown', reason: `"${model}" is not in the pricing registry.` };
  };

  const priceFor = (model: string): { id: string; price: ModelPrice } | null => {
    const r = lookup(model);
    return r.status === 'ok' ? { id: r.id, price: r.price } : null;
  };

  const costPerCall = (
    model: string,
    inputTokens: number,
    outputTokens: number,
    cachedTokens = 0,
    opts: CostOptions = {},
  ): number | null => {
    const p = priceFor(model);
    if (!p) return null;
    const cached = Math.min(Math.max(0, cachedTokens), Math.max(0, inputTokens));
    const written = Math.min(Math.max(0, opts.cacheWriteTokens ?? 0), Math.max(0, inputTokens - cached));
    const fresh = Math.max(0, inputTokens - cached - written);
    const inRate = opts.batch ? p.price.batchInput : p.price.input;
    const outRate = opts.batch ? p.price.batchOutput : p.price.output;
    // Cache multipliers stack with the batch discount (Anthropic documents this); scale by the batch ratio.
    const ratio = opts.batch && p.price.input > 0 ? p.price.batchInput / p.price.input : 1;
    return (fresh * inRate + cached * p.price.cachedInput * ratio + written * p.price.cacheWrite * ratio + outputTokens * outRate) / 1e6;
  };

  return { entries, lookup, priceFor, costPerCall };
}

export const REGISTRY: PricingRegistry = parsePricingRegistry(table);
const book = createPriceBook(REGISTRY.models);

/** Legacy map id -> price view. */
export const PRICES: Record<string, ModelPrice> = Object.fromEntries(REGISTRY.models.map(e => [e.id, toModelPrice(e)]));

/** Full lookup result, including why a model has no price (unknown or ambiguous). */
export const lookupPrice = (model: string): PriceLookup => book.lookup(model);

/** Normalises a model id and finds its price entry (alias, date suffix, provider prefix). Null when unknown or ambiguous. */
export const priceFor = (model: string): { id: string; price: ModelPrice } | null => book.priceFor(model);

/** 'unknown' covers both not-in-registry and ambiguous. */
export function priceStatus(model: string): 'verified' | 'unverified' | 'unknown' {
  const r = book.lookup(model);
  if (r.status !== 'ok') return 'unknown';
  return r.entry.verification === 'official-fetched' ? 'verified' : 'unverified';
}

/** USD cost of one call. Cached tokens are billed at the cached-input price. Null when the model has no known price. */
export const costPerCall = (
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
  opts: CostOptions = {},
): number | null => book.costPerCall(model, inputTokens, outputTokens, cachedTokens, opts);

/** USD per month. Unknown models contribute 0 here (legacy behaviour); use `monthlyCostOrNull` to tell them apart. */
export function monthlyCost(model: string, calls: number, inputTokens: number, outputTokens: number): number {
  return (costPerCall(model, inputTokens, outputTokens) ?? 0) * calls;
}

/** USD per month, or null when the model has no known price. */
export function monthlyCostOrNull(
  model: string,
  calls: number,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
): number | null {
  const per = costPerCall(model, inputTokens, outputTokens, cachedTokens);
  return per === null ? null : per * calls;
}

export interface CostTotals {
  /** Sum over models with a known price. */
  totalUsd: number;
  includedCount: number;
  /** Models that were left out of the total, with the reason. Never silently dropped. */
  excluded: { model: string; reason: string }[];
}

/** Totals monthly cost over items, excluding and reporting items whose model has no price. */
export function totalMonthlyCost(items: { model: string; calls: number; inputTokens: number; outputTokens: number }[]): CostTotals {
  const out: CostTotals = { totalUsd: 0, includedCount: 0, excluded: [] };
  for (const it of items) {
    const c = monthlyCostOrNull(it.model, it.calls, it.inputTokens, it.outputTokens);
    if (c === null) {
      const r = lookupPrice(it.model);
      out.excluded.push({ model: it.model, reason: r.status === 'ok' ? 'unpriced' : r.reason });
    } else {
      out.totalUsd += c;
      out.includedCount++;
    }
  }
  return out;
}

/** Oldest verification date (see PricingStatus.asOf). Returned as a string so existing callers keep working. */
export function pricingAsOf(entries: readonly PricingEntry[] = REGISTRY.models): string {
  const verified = entries
    .filter(e => e.verification === 'official-fetched' && e.verifiedAt)
    .map(e => e.verifiedAt as string)
    .sort();
  if (verified.length) return verified[0];
  return entries.map(e => e.effectiveDate).sort()[0] ?? '';
}

function ageDate(e: PricingEntry): string {
  return e.verification === 'official-fetched' && e.verifiedAt ? e.verifiedAt : e.effectiveDate;
}

/** Entries whose verification (or, for unverified ones, typed) date is older than maxAgeDays. Formatted for display. */
export function stalePrices(today = new Date(), maxAgeDays = 30, entries: readonly PricingEntry[] = REGISTRY.models): string[] {
  return entries
    .filter(e => ageInDays(ageDate(e), today) > maxAgeDays)
    .map(e => `${e.id} (${e.verification === 'official-fetched' ? 'verified' : 'typed'} ${ageDate(e)}, ${e.source})`);
}

/** Entries that were never read from an official page. */
export function unverifiedPrices(entries: readonly PricingEntry[] = REGISTRY.models): string[] {
  return entries.filter(e => e.verification !== 'official-fetched').map(e => e.id);
}

export function pricingStatus(today = new Date(), maxAgeDays = 30, entries: readonly PricingEntry[] = REGISTRY.models): PricingStatus {
  const unverifiedIds = unverifiedPrices(entries);
  return {
    asOf: pricingAsOf(entries),
    verifiedCount: entries.length - unverifiedIds.length,
    unverifiedCount: unverifiedIds.length,
    unverifiedIds,
    staleIds: entries.filter(e => ageInDays(ageDate(e), today) > maxAgeDays).map(e => e.id),
  };
}

/** Everything the API needs to show the registry honestly. */
export function pricingReport(today = new Date(), maxAgeDays = 30, entries: readonly PricingEntry[] = REGISTRY.models): PricingReport {
  const st = pricingStatus(today, maxAgeDays, entries);
  const stale = new Set(st.staleIds);
  return {
    currency: 'USD',
    unit: 'per 1M tokens',
    asOf: st.asOf,
    generatedAt: today.toISOString(),
    summary: { total: entries.length, verified: st.verifiedCount, unverified: st.unverifiedCount, stale: st.staleIds.length },
    warning:
      st.unverifiedCount > 0
        ? `${st.unverifiedCount} of ${entries.length} prices were not confirmed against an official page. Costs for those models are indicative only.`
        : null,
    models: entries.map(e => ({
      id: e.id,
      aliases: e.aliases,
      provider: e.provider,
      currency: e.currency,
      inputPerMTok: e.inputPerMTok,
      outputPerMTok: e.outputPerMTok,
      cachedInputPerMTok: e.cachedInputPerMTok ?? null,
      cacheWritePerMTok: e.cacheWritePerMTok ?? null,
      batchInputPerMTok: e.batchInputPerMTok ?? null,
      batchOutputPerMTok: e.batchOutputPerMTok ?? null,
      effectiveDate: e.effectiveDate,
      verification: e.verification,
      verifiedAt: e.verifiedAt ?? null,
      ageDays: ageInDays(ageDate(e), today),
      stale: stale.has(e.id),
      source: e.source,
      notes: e.notes ?? null,
    })),
  };
}
