// Cost analyzers. Each produces recommendations that start as unvalidated estimates, with an explicit explanation:
// the problem, the proposal, a saving RANGE, the assumptions behind it, quality risk, confidence and what must be
// replayed before the change may be called validated. Nothing here edits source code; diffs are suggestions.
import type { CallSite, Diff, Recommendation } from '../../../lib/types';
import { contentWords, estimateTokens, jaccard, repeats, shingles } from '../text';
import { CACHE_HIT_RATE, factsOf, MIN_CACHEABLE_TOKENS, siteCostPerCall, siteMonthlyCost, volumeProvenance } from './costmodel';
import { costPerCall, priceFor, priceStatus } from './pricing';
import type { Assumption, CostRecKind, CostRecommendation, RecommendationExplanation } from './types';

/** Kept for callers that typed sites with the old optional raw-arguments field. */
export type SiteWithArgs = CallSite;

/** USD per month at the site's current volume and token counts (0 when the model has no known price). */
export function siteCost(s: CallSite): number {
  return siteMonthlyCost(s) ?? 0;
}

/** Pairs of call sites that send the same or a near-identical prompt. */
export function redundantPairs(sites: CallSite[]): [string, string, number][] {
  const out: [string, string, number][] = [];
  for (let i = 0; i < sites.length; i++)
    for (let j = i + 1; j < sites.length; j++) {
      const a = sites[i],
        b = sites[j];
      if (/embed/i.test(a.api) || /embed/i.test(b.api)) continue;
      if (!a.systemPrompt || !b.systemPrompt) continue;
      // Word-pair overlap of the system prompts, plus whether both send the same user content
      const sim = jaccard(shingles(a.systemPrompt.text, 2), shingles(b.systemPrompt.text, 2));
      const ua = factsOf(a).userContentSig;
      const sameInput = !!ua && ua === factsOf(b).userContentSig && a.model === b.model;
      if (sim >= 0.5 || (sim >= 0.3 && sameInput)) out.push([a.id, b.id, sim]);
    }
  return out;
}

export function duplicateInstructionTokens(text: string): { tokens: number; examples: string[] } {
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(s => s.length > 20);
  const kept: { s: string; sh: Set<string> }[] = [];
  let tokens = 0;
  const examples: string[] = [];
  for (const s of sentences) {
    const sh = contentWords(s);
    const dup = kept.find(k => k.s.toLowerCase() === s.toLowerCase() || (repeats(k.sh, sh) && k.sh.size >= sh.size));
    if (dup) {
      tokens += estimateTokens(s);
      if (examples.length < 3) examples.push(s);
    } else kept.push({ s, sh });
  }
  return { tokens, examples };
}

function lineWith(fileText: string | undefined, lines: [number, number], re: RegExp): string | null {
  if (!fileText) return null;
  const ls = fileText.split('\n').slice(lines[0] - 1, lines[1]);
  return ls.find(l => re.test(l)) ?? null;
}

export function computeFlags(sites: CallSite[], pairs: [string, string, number][]): void {
  for (const s of sites) {
    const f: string[] = [];
    if (s.inLoop) f.push('In a loop');
    if (s.systemPrompt?.static && s.systemPrompt.tokens >= 1024) f.push('Large static prompt');
    for (const [a, b] of pairs) if (a === s.id || b === s.id) f.push(`Redundant with ${(a === s.id ? b : a).split('#')[1]}`);
    if (s.maxTokens == null && !/embed/i.test(s.api)) f.push('No max-tokens cap');
    if (!s.hasTimeout) f.push('No timeout set');
    if (!s.hasRetry) f.push('No retry');
    if (s.modelResolved === 'dynamic') f.push('Model not resolved');
    else if (!priceFor(s.model)) f.push('Price unknown');
    else if (priceStatus(s.model) === 'unverified') f.push('Price unverified');
    s.flags = f;
    s.monthlyCostUsd = siteMonthlyCost(s);
  }
}

/* ---------------- explanation helpers ---------------- */

type Level = 'low' | 'medium' | 'high';
const DOWN: Record<Level, Level> = { high: 'medium', medium: 'low', low: 'low' };

function baseAssumptions(s: CallSite): Assumption[] {
  const f = factsOf(s);
  const measured = s.outputTokensSource === 'usage';
  const vol = volumeProvenance(s);
  const out: Assumption[] = [
    {
      label: 'Requests per month',
      value: s.callsPerMonth,
      basis: vol === 'assumed' ? 'assumed' : vol,
    },
  ];
  if (measured) {
    out.push({ label: 'Input tokens per call', value: s.inputTokens, basis: 'measured' });
    out.push({ label: 'Output tokens per call', value: s.outputTokens, basis: 'measured' });
  } else if (f.inputBasis.kind === 'embedding') {
    out.push({ label: 'Input tokens per call (assumed text length)', value: s.inputTokens, basis: 'assumed' });
  } else {
    out.push({ label: 'Static system-prompt tokens', value: f.inputBasis.systemPromptTokens, basis: 'from-code' });
    out.push({ label: 'User-content tokens per call', value: f.inputBasis.userTokensAssumed, basis: 'assumed' });
    out.push({
      label: 'Output tokens per call',
      value: s.outputTokens,
      basis: f.outputBasis === 'max-tokens-cap' ? 'from-code' : 'assumed',
    });
  }
  const ps = priceStatus(s.model);
  out.push({
    label: `List price of ${s.model}`,
    value: ps === 'verified' ? 'read from the provider pricing page' : ps === 'unverified' ? 'unverified (typed from memory)' : 'unknown',
    basis: ps === 'verified' ? 'from-code' : 'assumed',
  });
  return out;
}

/** Confidence is capped one level when the model's price is not verified, and the reason says so. */
function confidence(s: CallSite, level: Level, reason: string): RecommendationExplanation['confidence'] {
  if (priceStatus(s.model) === 'verified') return { level, reason };
  return { level: DOWN[level], reason: `${reason} The list price for ${s.model} is not verified, so any dollar figure is indicative.` };
}

const EVAL_REPLAY =
  'Replay a representative sample of real inputs through the current and the proposed configuration and show non-inferiority within a margin declared before the run (see the evaluation methodology). Until an experiment returns "validated", the saving is an estimate.';

const range = (low: number, high: number): NonNullable<RecommendationExplanation['savingRange']> => ({
  low: Math.max(0, Math.min(low, high)),
  high: Math.max(0, Math.max(low, high)),
  unit: 'USD/month',
  provenance: 'estimated',
});

interface Parts {
  id: string;
  site: CallSite;
  kind: CostRecKind;
  title: string;
  problem: string;
  proposal: string;
  saving: { low: number; high: number } | null;
  extraAssumptions?: Assumption[];
  risk: { level: Level; reason: string };
  confidence: RecommendationExplanation['confidence'];
  evaluation: string;
  change: Diff;
  candidate?: CostRecommendation['candidate'];
  replayable: boolean;
}

function build(p: Parts): CostRecommendation {
  const savingRange = p.saving ? range(p.saving.low, p.saving.high) : null;
  return {
    id: p.id,
    siteId: p.site.id,
    kind: p.kind,
    title: p.title,
    detail: `${p.problem} ${p.proposal}`,
    saving: savingRange ? { low: savingRange.low, high: savingRange.high } : null,
    qualityRisk: p.risk.level,
    status: 'unvalidated',
    change: p.change,
    candidate: p.candidate,
    replayable: p.replayable,
    explanation: {
      problem: p.problem,
      proposal: p.proposal,
      savingRange,
      assumptions: [...baseAssumptions(p.site), ...(p.extraAssumptions ?? [])],
      qualityRisk: p.risk,
      confidence: p.confidence,
      evaluationRequirement: p.evaluation,
      suggestedDiff: p.change,
    },
  };
}

/* ---------------- recommendations ---------------- */

/** Share of calls assumed routable to a cheap model, and how often the cheap answer is rejected and re-asked. */
export const ROUTING_ASSUMPTION = { routedLow: 0.3, routedHigh: 0.6, escalationRate: 0.2 } as const;

const STRUCTURED_DIFF: Record<string, { del: string[]; add: string[] }> = {
  openai: {
    del: [],
    add: ['    response_format: { type: "json_schema", json_schema: { name: "result", strict: true, schema: RESULT_SCHEMA } },'],
  },
  anthropic: {
    del: [],
    add: [
      '    tools: [{ name: "result", description: "Return the result", input_schema: RESULT_SCHEMA }],',
      '    tool_choice: { type: "tool", name: "result" },',
    ],
  },
  google: { del: [], add: ['    generationConfig: { responseMimeType: "application/json", responseSchema: RESULT_SCHEMA },'] },
  aisdk: { del: ['generateText({'], add: ['generateObject({', '  schema: ResultSchema,'] },
};

export function recommend(
  sites: CallSite[],
  pairs: [string, string, number][],
  fileText: (p: string) => string | undefined,
): CostRecommendation[] {
  const recs: CostRecommendation[] = [];
  let n = 0;
  const id = () => `R${++n}`;
  for (const s of sites) {
    const f = factsOf(s);
    const perCall = siteCostPerCall(s);
    const price = priceFor(s.model);
    const text = fileText(s.file);
    const modelLine = lineWith(text, s.lines, /\bmodel/) ?? `model: "${s.model}"`;
    const isEmbed = /embed/i.test(s.api);
    const measured = s.outputTokensSource === 'usage';

    // Model fit
    if (price?.price.cheaper && !isEmbed && (f.classifyTask || s.outputTokens <= 50)) {
      const alt = price.price.cheaper;
      // High end: the cheaper model uses the same tokens. Low end: it needs 20% more input and 50% more output.
      const altSame = costPerCall(alt, s.inputTokens, s.outputTokens);
      const altWorse = costPerCall(alt, s.inputTokens * 1.2, s.outputTokens * 1.5);
      if (perCall !== null && altSame !== null && altWorse !== null && perCall - altSame > 0) {
        recs.push(
          build({
            id: id(),
            site: s,
            kind: 'model-fit',
            title: `Try ${alt} for ${s.fn}`,
            problem: `${s.fn} returns short, label-like answers (about ${s.outputTokens} tokens) on ${s.model}.`,
            proposal: `A smaller model such as ${alt} often matches on this kind of task. The quality gate decides.`,
            saving: { low: (perCall - altWorse) * s.callsPerMonth, high: (perCall - altSame) * s.callsPerMonth },
            extraAssumptions: [
              { label: 'Candidate model', value: alt, basis: 'assumed' },
              { label: 'Candidate token use vs current (low end of the range)', value: '+20% input, +50% output', basis: 'assumed' },
            ],
            risk: {
              level: 'medium',
              reason: 'A smaller model can disagree with the current one on edge cases; the size of that effect is unknown until measured.',
            },
            confidence: confidence(
              s,
              f.classifyTask ? 'medium' : 'low',
              f.classifyTask
                ? 'The prompt or arguments describe a classification-style task.'
                : 'Only the short output length suggests a simple task.',
            ),
            evaluation: EVAL_REPLAY,
            change: { del: [modelLine], add: [modelLine.replace(s.model, alt).replace(/\b(MODEL|model)\b(?=\s*[,)])/, `"${alt}"`)] },
            candidate: { model: alt },
            replayable: true,
          }),
        );
      }
    }

    // Model routing: cheap model first, escalate to the current one. Only when the code itself shows mixed difficulty.
    if (price?.price.cheaper && !isEmbed && !f.classifyTask && f.difficultySignal && s.outputTokens > 50 && perCall !== null) {
      const alt = price.price.cheaper;
      const cheap = costPerCall(alt, s.inputTokens, s.outputTokens);
      if (cheap !== null) {
        const { routedLow, routedHigh, escalationRate: e } = ROUTING_ASSUMPTION;
        const perRouted = perCall - (cheap + e * perCall); // saving per routed call after paying for escalations
        if (perRouted > 0) {
          recs.push(
            build({
              id: id(),
              site: s,
              kind: 'model-routing',
              title: `Route easy ${s.fn} requests to ${alt}, escalate the rest`,
              problem: `The code around ${s.fn} branches on request difficulty or complexity, yet every request uses ${s.model}.`,
              proposal: `Send requests judged easy to ${alt} first and fall back to ${s.model} when a cheap answer fails a check or low-confidence signal.`,
              saving: { low: routedLow * perRouted * s.callsPerMonth, high: routedHigh * perRouted * s.callsPerMonth },
              extraAssumptions: [
                {
                  label: 'Share of requests routed to the cheap model',
                  value: `${routedLow * 100}% to ${routedHigh * 100}%`,
                  basis: 'assumed',
                },
                { label: 'Share of routed requests escalated (paid twice)', value: `${e * 100}%`, basis: 'assumed' },
              ],
              risk: {
                level: 'high',
                reason: 'A router that sends hard requests to the cheap model silently lowers quality on exactly those requests.',
              },
              confidence: confidence(
                s,
                'low',
                'Difficulty branching was found in the code, but the real mix of easy and hard requests is unknown.',
              ),
              evaluation: `${EVAL_REPLAY} Also report the escalation rate and evaluate quality separately on the requests the router sends to the cheap model.`,
              change: {
                del: [modelLine],
                add: [
                  modelLine.replace(s.model, `isEasy(input) ? "${alt}" : "${s.model}"`),
                  '// on a failed check: retry once with the larger model',
                ],
              },
              candidate: { model: alt },
              replayable: false,
            }),
          );
        }
      }
    }

    // Prompt caching (explicit-caching providers; OpenAI caches long prefixes automatically)
    if (
      s.systemPrompt?.static &&
      s.systemPrompt.tokens >= MIN_CACHEABLE_TOKENS &&
      price &&
      /Anthropic|Google/.test(s.provider) &&
      !f.cacheConfigured
    ) {
      const P = s.systemPrompt.tokens;
      const savePerCall = (h: number) => (P * (price.price.input - h * price.price.cachedInput - (1 - h) * price.price.cacheWrite)) / 1e6;
      const low = savePerCall(CACHE_HIT_RATE.low) * s.callsPerMonth;
      const high = savePerCall(CACHE_HIT_RATE.high) * s.callsPerMonth;
      if (high > 0) {
        recs.push(
          build({
            id: id(),
            site: s,
            kind: 'prompt-caching',
            title: `Cache the ${P.toLocaleString()}-token system prompt`,
            problem: 'The same system prompt is sent on every call and billed at the full input price.',
            proposal: 'Marking it as cacheable bills repeat reads at the cached-input price.',
            saving: { low, high },
            extraAssumptions: [
              {
                label: 'Cache hit rate',
                value: `${CACHE_HIT_RATE.low * 100}% to ${CACHE_HIT_RATE.high * 100}% of calls`,
                basis: 'assumed',
              },
              {
                label: 'Cache-write price',
                value:
                  price.price.cacheWrite === price.price.input
                    ? 'same as input (not separately listed)'
                    : `${price.price.cacheWrite} USD per 1M tokens`,
                basis: 'from-code',
              },
            ],
            risk: { level: 'low', reason: 'Same prompt and same model; only billing changes.' },
            confidence: confidence(
              s,
              'medium',
              'The mechanics are well defined; the hit rate depends on call spacing (cache lifetime is minutes) and is assumed.',
            ),
            evaluation:
              'No quality evaluation is needed (same model and prompt). Verify the real hit rate from the provider usage fields (for example cache_read_input_tokens) before treating the saving as measured.',
            change: { del: ['    system,'], add: ['    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],'] },
            candidate: { model: s.model },
            replayable: false,
          }),
        );
      }
    }

    // Output caps
    if (s.maxTokens == null && !isEmbed) {
      const cap = Math.max(64, Math.ceil((s.outputTokens * 2) / 50) * 50);
      recs.push(
        build({
          id: id(),
          site: s,
          kind: 'output-cap',
          title: `Set an output limit on ${s.fn}`,
          problem: 'Without a limit, an unusual input can produce a very long and expensive answer.',
          proposal: `Cap the output (for example ${cap} tokens). No saving is claimed; this bounds the worst case.`,
          saving: null,
          risk: { level: 'low', reason: 'A cap set too low truncates answers; choose it from observed output lengths.' },
          confidence: confidence(s, 'high', 'The absence of a cap is read directly from the call.'),
          evaluation: 'Check the 99th-percentile output length in real traffic and set the cap above it.',
          change: { del: [], add: [s.file.endsWith('.py') ? `    max_tokens=${cap},` : `    max_tokens: ${cap},`] },
          replayable: false,
        }),
      );
    }

    // Batching
    if (s.inLoop && !s.streaming && price && /OpenAI|Anthropic|Google/.test(s.provider)) {
      const batchPer = costPerCall(s.model, s.inputTokens, s.outputTokens, 0, { batch: true });
      if (perCall !== null && batchPer !== null && perCall - batchPer > 0) {
        const saving = (perCall - batchPer) * s.callsPerMonth;
        recs.push(
          build({
            id: id(),
            site: s,
            kind: 'batching',
            title: `Send ${s.fn} calls through the batch API`,
            problem: 'This call runs inside a loop and is billed at the synchronous price.',
            proposal:
              'If the results are not needed right away, the provider batch API costs about half. Check that nobody waits on these results.',
            saving: { low: saving * 0.5, high: saving },
            extraAssumptions: [
              { label: 'Share of these calls that can wait for batch turnaround', value: '50% to 100%', basis: 'assumed' },
            ],
            risk: { level: 'low', reason: 'Same model and prompt; results arrive later (up to 24 hours).' },
            confidence: confidence(
              s,
              'medium',
              'Batch prices are listed by the provider; whether the work can tolerate the delay is not visible in code.',
            ),
            evaluation: 'No quality evaluation is needed. Confirm the latency requirement with the product owner.',
            change: {
              del: [`for (const item of items) await ${s.fn}(item);`],
              add: [`await submitBatch(items.map(to${s.fn[0].toUpperCase() + s.fn.slice(1)}Request));`],
            },
            replayable: false,
          }),
        );
      }
    }

    // Prompt bloat
    if (s.systemPrompt && s.systemPrompt.tokens >= 300) {
      const dup = duplicateInstructionTokens(s.systemPrompt.text);
      if (dup.tokens >= s.systemPrompt.tokens * 0.05 && price) {
        const saving = (s.callsPerMonth * dup.tokens * price.price.input) / 1e6;
        recs.push(
          build({
            id: id(),
            site: s,
            kind: 'prompt-bloat',
            title: `Remove repeated instructions from the ${s.fn} prompt`,
            problem: `About ${dup.tokens.toLocaleString()} of ${s.systemPrompt.tokens.toLocaleString()} prompt tokens repeat earlier instructions.`,
            proposal: 'Use Optimise to produce a shorter rewrite that keeps every rule.',
            saving: { low: saving * 0.5, high: saving },
            extraAssumptions: [
              { label: 'Repeated prompt tokens found', value: dup.tokens, basis: 'from-code' },
              { label: 'Share of the repeated tokens that can be removed', value: '50% to 100%', basis: 'assumed' },
            ],
            risk: { level: 'medium', reason: 'Removing text can drop an instruction the duplicate check judged redundant.' },
            confidence: confidence(s, 'medium', 'Duplicate sentences are detected by word overlap, not by meaning.'),
            evaluation: EVAL_REPLAY,
            change: { del: dup.examples.map(e => e.slice(0, 120)), add: [] },
            replayable: false,
          }),
        );
      }
    }

    // Context trimming
    if (f.historyPassed) {
      recs.push(
        build({
          id: id(),
          site: s,
          kind: 'context-trimming',
          title: `Send only the relevant part of the history to ${s.fn}`,
          problem: 'The whole conversation or document is sent on each call.',
          proposal: 'A recent window or a summary is often enough. No saving is estimated without usage data.',
          saving: null,
          risk: { level: 'high', reason: 'Dropping context can remove facts the answer depends on.' },
          confidence: confidence(
            s,
            measured ? 'medium' : 'low',
            'The history pass-through is read from the code; how long histories get is unknown.',
          ),
          evaluation: EVAL_REPLAY,
          change: { del: ['messages: allMessages,'], add: ['messages: allMessages.slice(-10),'] },
          replayable: false,
        }),
      );
    }

    // Structured output: the code parses the model's text as JSON without asking the provider for a schema
    if (f.parsesJson && !f.structuredOutputConfigured && !isEmbed) {
      const key = /Vercel/.test(s.provider)
        ? 'aisdk'
        : /Anthropic/.test(s.provider)
          ? 'anthropic'
          : /Google/.test(s.provider)
            ? 'google'
            : 'openai';
      recs.push(
        build({
          id: id(),
          site: s,
          kind: 'structured-output',
          title: `Ask ${s.fn} for schema-constrained JSON`,
          problem:
            'The code parses the model reply with JSON.parse (or json.loads), which fails when the model adds text or breaks the format.',
          proposal: 'Request structured output (a JSON schema) from the provider so the reply is valid by construction.',
          saving: null,
          risk: { level: 'low', reason: 'Output shape becomes stricter; very restrictive schemas can reduce answer quality.' },
          confidence: confidence(s, 'medium', 'JSON parsing of model text was found in the same function as the call.'),
          evaluation: 'Replay a sample and compare the parse-failure rate and answer agreement with and without the schema.',
          change: STRUCTURED_DIFF[key],
          replayable: false,
        }),
      );
    }
  }

  // Redundant calls: remove the cheaper of each pair by folding it into the other
  for (const [a, b, sim] of pairs) {
    const A = sites.find(s => s.id === a)!,
      B = sites.find(s => s.id === b)!;
    const [keep, drop] = siteCost(A) >= siteCost(B) ? [A, B] : [B, A];
    const c = siteCost(drop);
    recs.push(
      build({
        id: id(),
        site: drop,
        kind: 'redundant',
        title: `Fold ${drop.fn} into ${keep.fn}`,
        problem: `${drop.fn} and ${keep.fn} send system prompts that are ${Math.round(sim * 100)}% the same.`,
        proposal: 'One call can return both answers.',
        saving: { low: c * 0.5, high: c },
        extraAssumptions: [
          { label: 'Prompt similarity', value: `${Math.round(sim * 100)}%`, basis: 'from-code' },
          { label: 'Share of the dropped call that disappears', value: '50% to 100%', basis: 'assumed' },
        ],
        risk: { level: 'medium', reason: 'Asking one prompt for two answers can lower the quality of each.' },
        confidence: confidence(drop, 'low', 'Similarity is a word-overlap measure; the two calls may serve different purposes.'),
        evaluation: EVAL_REPLAY,
        change: {
          del: [`const r2 = await ${drop.fn}(input);`],
          add: [`const { ...r1, ...r2 } = await ${keep.fn}(input); // one call, both fields`],
        },
        replayable: false,
      }),
    );
  }
  return recs;
}

/**
 * Wraps a recommendation created elsewhere (for example by the optimiser route) with an explanation, so every
 * recommendation has the same shape. The saving range is carried over unchanged and stays an estimate.
 */
export function withExplanation(r: Recommendation, site?: CallSite): CostRecommendation {
  const existing = (r as Partial<CostRecommendation>).explanation;
  if (existing) return r as CostRecommendation;
  return {
    ...r,
    explanation: {
      problem: r.detail,
      proposal: r.title,
      savingRange: r.saving ? { low: r.saving.low, high: r.saving.high, unit: 'USD/month', provenance: 'estimated' } : null,
      assumptions: site ? baseAssumptions(site) : [],
      qualityRisk: { level: r.qualityRisk, reason: 'Not assessed beyond the stated risk level.' },
      confidence: { level: 'low', reason: 'Created outside the analyzers; no confidence analysis was run.' },
      evaluationRequirement: EVAL_REPLAY,
      suggestedDiff: r.change,
    },
  };
}
