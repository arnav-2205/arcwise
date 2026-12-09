// Cost model with explicit provenance: every number says whether it is estimated (from code and assumptions)
// or measured (from a usage import or a replay).
//
//   per call   = ( fresh x P_in + cached x P_cached + written x P_write + output x P_out ) / 1e6
//   per month  = per call x requests per month
//
// where fresh + cached + written = input tokens. Input tokens (estimated) = static system-prompt tokens + a
// labelled assumption for the user's content. Output tokens (estimated) = min(max_tokens cap, heuristic).
import type { CallSite } from '../../../lib/types';
import { CLASSIFY_OUTPUT_RE, CLASSIFY_TASK_RE } from './astdetect';
import { costPerCall, lookupPrice, priceStatus } from './pricing';
import type { Provenance, SiteFacts } from './types';

/** Share of calls that read a cached prompt, used when the code marks the prompt cacheable. A band is used for savings. */
export const CACHE_HIT_RATE = { low: 0.7, assumed: 0.8, high: 0.95 } as const;

/** Prompt tokens below this are not cached by providers (OpenAI and Anthropic minimums are about 1024). */
export const MIN_CACHEABLE_TOKENS = 1024;

const HISTORY =
  /\.\.\.\s*(history|messages|thread|conversation)|\b(messages|contents?)\s*[:=]\s*(history|thread|conversation|all_?[mM]essages|transcript)\b|JSON\.stringify\(\s*(thread|history|doc)/;

type LegacySite = CallSite & { facts?: SiteFacts };

/**
 * Facts for a site. Sites created by this version carry `facts`; analyses stored before it kept raw `argsText`, so
 * booleans are derived from that text when present. With neither, conservative defaults (nothing detected) apply.
 */
export function factsOf(site: CallSite): SiteFacts {
  const s = site as LegacySite;
  if (s.facts) return s.facts;
  const args = s.argsText ?? '';
  const prompt = s.systemPrompt?.text ?? '';
  return {
    cacheConfigured: /cache_control|cachedContent/.test(args),
    historyPassed: HISTORY.test(args),
    classifyTask: CLASSIFY_TASK_RE.test(prompt) || CLASSIFY_TASK_RE.test(args),
    parsesJson: false,
    structuredOutputConfigured: /\b(response_format|responseSchema|response_schema|json_schema|tool_choice)\b/.test(args),
    difficultySignal: false,
    userContentSig: /role["']?\s*[:=]\s*["']user["']\s*,\s*["']?content["']?\s*[:=]\s*([^,}\n]+)/.exec(args)?.[1].trim() ?? null,
    promptOrigin: null,
    detector: 'regex',
    inputBasis: {
      systemPromptTokens: s.systemPrompt?.tokens ?? 0,
      userTokensAssumed: Math.max(0, s.inputTokens - (s.systemPrompt?.tokens ?? 0)),
      kind: /embed/i.test(s.api) ? 'embedding' : 'chat',
    },
    outputBasis: /embed/i.test(s.api)
      ? 'embedding'
      : CLASSIFY_OUTPUT_RE.test(prompt + args)
        ? 'classification-heuristic'
        : 'general-heuristic',
  };
}

export type VolumeProvenance = 'assumed' | 'user' | 'measured';

export function volumeProvenance(site: Pick<CallSite, 'callsSource'>): VolumeProvenance {
  return site.callsSource === 'usage' ? 'measured' : site.callsSource === 'user' ? 'user' : 'assumed';
}

/** Tokens count as measured when a usage import supplied them. */
export function tokensProvenance(site: Pick<CallSite, 'outputTokensSource'>): Provenance {
  return site.outputTokensSource === 'usage' ? 'measured' : 'estimated';
}

export interface CachingModel {
  /** Tokens billed at the cached-read price per call (expected value under the assumed hit rate). */
  cachedTokens: number;
  /** Tokens billed at the cache-write price per call (expected value). */
  writtenTokens: number;
  hitRate: number;
  provenance: 'assumed';
}

/** Caching applies only to estimated token counts (measured usage already reflects whatever caching happened). */
export function cachingOf(site: CallSite): CachingModel | null {
  const f = factsOf(site);
  const p = site.systemPrompt;
  if (!f.cacheConfigured || !p?.static || p.tokens < MIN_CACHEABLE_TOKENS || tokensProvenance(site) === 'measured') return null;
  const h = CACHE_HIT_RATE.assumed;
  return { cachedTokens: p.tokens * h, writtenTokens: p.tokens * (1 - h), hitRate: h, provenance: 'assumed' };
}

/** USD per call at the site's current token counts, or null when the model has no known price. */
export function siteCostPerCall(site: CallSite): number | null {
  const c = cachingOf(site);
  return costPerCall(site.model, site.inputTokens, site.outputTokens, c?.cachedTokens ?? 0, { cacheWriteTokens: c?.writtenTokens ?? 0 });
}

/** USD per month, or null when the model has no known price. */
export function siteMonthlyCost(site: CallSite): number | null {
  const per = siteCostPerCall(site);
  return per === null ? null : per * site.callsPerMonth;
}

export interface CostModel {
  provider: string;
  model: string;
  /** verified = the price came from an official page. unverified = typed from memory. unknown = no price: excluded from totals. */
  priceStatus: 'verified' | 'unverified' | 'unknown';
  priceNote: string | null;
  inputTokens: {
    value: number;
    provenance: Provenance;
    parts: { label: string; tokens: number; basis: 'from-code' | 'assumed' | 'measured' }[];
  };
  outputTokens: { value: number; provenance: Provenance; basis: string };
  requestsPerMonth: { value: number; provenance: VolumeProvenance };
  caching: CachingModel | null;
  perCallUsd: number | null;
  monthlyUsd: number | null;
  /** measured only when both tokens and volume came from usage data. */
  monthlyProvenance: Provenance;
  formula: string;
}

const OUTPUT_BASIS_TEXT: Record<SiteFacts['outputBasis'], string> = {
  embedding: 'embeddings return vectors, not billed output tokens',
  'classification-heuristic': 'heuristic: about 20 tokens for a classification-style answer',
  'general-heuristic': 'heuristic: about 400 tokens for a free-text answer',
  'max-tokens-cap': 'the max_tokens cap in the code, which is lower than the heuristic',
};

export function describeCost(site: CallSite): CostModel {
  const f = factsOf(site);
  const tokensMeasured = tokensProvenance(site) === 'measured';
  const lookup = lookupPrice(site.model);
  const caching = cachingOf(site);
  const per = siteCostPerCall(site);
  const parts: CostModel['inputTokens']['parts'] = tokensMeasured
    ? [{ label: 'average input tokens from the usage import', tokens: site.inputTokens, basis: 'measured' }]
    : f.inputBasis.kind === 'embedding'
      ? [{ label: 'assumed text length per embedding call', tokens: f.inputBasis.userTokensAssumed, basis: 'assumed' }]
      : [
          { label: 'static system prompt', tokens: f.inputBasis.systemPromptTokens, basis: 'from-code' },
          { label: 'user content (assumed)', tokens: f.inputBasis.userTokensAssumed, basis: 'assumed' },
        ];
  const vol = volumeProvenance(site);
  return {
    provider: site.provider,
    model: site.model,
    priceStatus: priceStatus(site.model),
    priceNote:
      lookup.status === 'ok'
        ? lookup.entry.verification === 'official-fetched'
          ? null
          : 'Price was not verified against an official page.'
        : lookup.reason,
    inputTokens: { value: site.inputTokens, provenance: tokensMeasured ? 'measured' : 'estimated', parts },
    outputTokens: {
      value: site.outputTokens,
      provenance: tokensMeasured ? 'measured' : 'estimated',
      basis: tokensMeasured ? 'average from the usage import' : OUTPUT_BASIS_TEXT[f.outputBasis],
    },
    requestsPerMonth: { value: site.callsPerMonth, provenance: vol },
    caching,
    perCallUsd: per,
    monthlyUsd: per === null ? null : per * site.callsPerMonth,
    monthlyProvenance: tokensMeasured && vol === 'measured' ? 'measured' : 'estimated',
    formula: 'monthly = requests x (fresh x P_in + cached x P_cached + written x P_write + output x P_out) / 1e6',
  };
}
