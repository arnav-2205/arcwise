// Re-runs the cost analyzers after volumes, usage or prompts change, keeping validation state.
import type { Analysis, Recommendation } from '../lib/types';
import { siteQuality } from '../lib/savings';
import { computeFlags, recommend, redundantPairs, withExplanation } from './engine/tokenwise/analyzers';
import type { CostRecommendation } from './engine/tokenwise/types';

export function recomputeCost(a: Analysis, fileText: (p: string) => string | undefined = () => undefined): void {
  const old = new Map(a.recommendations.map(r => [`${r.siteId}|${r.kind}`, r]));
  const pairs = redundantPairs(a.callSites);
  computeFlags(a.callSites, pairs);
  const fresh = recommend(a.callSites, pairs, fileText);
  const merged: CostRecommendation[] = fresh.map(r => {
    const prev = old.get(`${r.siteId}|${r.kind}`);
    if (!prev) return r;
    // The optimiser's rewrite was priced from the rewrite itself; keep that figure and say so in the explanation.
    const keepSaving = prev.kind === 'prompt-bloat' && !!prev.candidate?.systemPrompt;
    const saving = keepSaving ? prev.saving : r.saving;
    return {
      ...r,
      id: prev.id,
      status: prev.status, // validation state (validated, inconclusive, at risk) survives a recompute
      validationId: prev.validationId,
      candidate: prev.candidate?.systemPrompt ? { ...r.candidate, ...prev.candidate } : (r.candidate ?? prev.candidate),
      replayable: prev.replayable || r.replayable,
      change: prev.change, // the diff was built from the source, which is deleted after the analysis
      saving,
      explanation: {
        ...r.explanation,
        suggestedDiff: prev.change,
        savingRange:
          saving && r.explanation.savingRange
            ? { ...r.explanation.savingRange, low: saving.low, high: saving.high }
            : r.explanation.savingRange,
      },
    };
  });
  // Keep recommendations that only exist because the user ran the optimiser
  for (const r of a.recommendations) {
    if (!merged.some(m => m.id === r.id) && r.candidate?.systemPrompt) merged.push(withExplanation(r));
  }
  // Ids must stay unique
  const used = new Set<string>();
  let n = Math.max(0, ...merged.map(r => Number(r.id.slice(1)) || 0));
  for (const r of merged) {
    if (used.has(r.id)) r.id = `R${++n}`;
    used.add(r.id);
  }
  // TODO(lead): drop this cast once lib/types Recommendation['kind'] includes 'model-routing' | 'structured-output'
  // and Recommendation has the optional `explanation` field (see docs/agent-notes/A6a-cost.md).
  a.recommendations = merged as unknown as Recommendation[];
  for (const s of a.callSites) s.quality = siteQuality(s, a.recommendations);
}
