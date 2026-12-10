/**
 * Edits to the cost model of a finished analysis: call volume, imported usage, and prompt rewrites. Each edit is
 * applied to the legacy document, the analyzers re-run (server/cost.ts), and the changes are written back in one
 * transaction (writeBack.ts). Responses are the re-assembled document, as the UI expects.
 */
import type { Analysis } from '../../lib/types';
import { siteQuality } from '../../lib/savings';
import { recomputeCost } from '../cost';
import type { DataLayer } from '../db';
import { replayProvider } from '../engine/gate/replay';
import { NullLlm, type Llm } from '../engine/llm';
import { withExplanation } from '../engine/tokenwise/analyzers';
import { optimisePrompt } from '../engine/tokenwise/optimise';
import { priceFor } from '../engine/tokenwise/pricing';
import { parseUsage, UsageImportError } from '../engine/tokenwise/usage';
import { badRequest, conflict, notFound } from '../http/errors';
import { assembleAnalysis, type Assembled } from './assembler';
import { readConsent } from './legacyMap';
import { writeBackCost } from './writeBack';

export interface CostServiceDeps {
  data: DataLayer;
  /** The server's model; used for prompt rewrites only when the analysis carries the user's consent. */
  llm: Llm;
}

export function createCostService(deps: CostServiceDeps) {
  const { data } = deps;

  async function load(userId: string, analysisId: string): Promise<Assembled> {
    const asm = await assembleAnalysis(data, userId, analysisId);
    if (!asm) throw notFound('Analysis');
    if (asm.index.detail.status !== 'completed') throw conflict('Wait until the analysis has finished.');
    return asm;
  }

  async function save(userId: string, asm: Assembled, a: Analysis): Promise<Analysis> {
    await writeBackCost(data, asm, a);
    const fresh = await assembleAnalysis(data, userId, a.id);
    if (!fresh) throw notFound('Analysis');
    return fresh.analysis;
  }

  return {
    async setVolume(userId: string, analysisId: string, siteId: string, callsPerMonth: number): Promise<Analysis> {
      const asm = await load(userId, analysisId);
      const a = asm.analysis;
      const s = a.callSites.find(x => x.id === siteId);
      if (!s) throw notFound('Call site');
      s.callsPerMonth = Math.round(callsPerMonth);
      s.callsSource = 'user';
      recomputeCost(a);
      return save(userId, asm, a);
    },

    async importUsage(userId: string, analysisId: string, name: string, text: string) {
      const asm = await load(userId, analysisId);
      const a = asm.analysis;
      let parsed: ReturnType<typeof parseUsage>;
      try {
        parsed = parseUsage(name, text);
      } catch (e) {
        if (e instanceof UsageImportError) throw badRequest(e.message);
        throw e;
      }
      if (!parsed.models.length)
        throw badRequest(
          'No rows with a model name were found. Arcwise reads OpenAI or Anthropic usage CSV, Langfuse, Helicone and OpenTelemetry GenAI JSON.',
        );
      const matched: string[] = [];
      for (const m of parsed.models) {
        const id = priceFor(m.model)?.id ?? m.model;
        const sites = a.callSites.filter(s => (priceFor(s.model)?.id ?? s.model) === id);
        if (!sites.length || !m.requests) continue;
        matched.push(m.model);
        // Volume is split evenly across call sites on the same model, which is stated in the UI.
        for (const s of sites) {
          s.callsPerMonth = Math.round(m.requests / sites.length);
          if (m.inputTokens) s.inputTokens = Math.round(m.inputTokens / m.requests);
          if (m.outputTokens) {
            s.outputTokens = Math.round(m.outputTokens / m.requests);
            s.outputTokensSource = 'usage';
          }
          s.callsSource = 'usage';
        }
      }
      recomputeCost(a);
      await data.userData.addUsageImport(userId, analysisId, { name: name.slice(0, 120), format: parsed.format, rows: parsed.rows });
      const analysis = await save(userId, asm, a);
      return { analysis, matched, unmatched: parsed.models.map(m => m.model).filter(m => !matched.includes(m)) };
    },

    async optimise(userId: string, analysisId: string, siteId: string) {
      const asm = await load(userId, analysisId);
      const a = asm.analysis;
      const s = a.callSites.find(x => x.id === siteId);
      if (!s?.systemPrompt) throw badRequest('That call site has no system prompt to optimise.');
      const usage = { inputTokens: 0, outputTokens: 0 };
      // Consent gate: the (already redacted) prompt goes to the server's model only if the user opted in for this analysis.
      const llm = readConsent(asm.index.detail.llmUsage) && deps.llm.available ? deps.llm : new NullLlm();
      const result = await optimisePrompt(s.systemPrompt.text, llm, usage);
      const saved = result.before - result.after;
      let analysis = a;
      if (saved > 0) {
        const price = priceFor(s.model);
        const saving = price ? (s.callsPerMonth * saved * price.price.input) / 1e6 : 0;
        let rec = a.recommendations.find(r => r.siteId === s.id && r.kind === 'prompt-bloat');
        if (!rec) {
          rec = {
            id: `R${a.recommendations.length + 1}`,
            siteId: s.id,
            kind: 'prompt-bloat',
            title: '',
            detail: '',
            saving: null,
            qualityRisk: 'medium',
            status: 'unvalidated',
            change: { del: [], add: [] },
            replayable: true,
          };
          a.recommendations.push(rec);
        }
        Object.assign(rec, {
          title: `Use the shorter ${s.fn} prompt`,
          detail: `Rewrite cuts the system prompt from about ${result.before.toLocaleString()} to ${result.after.toLocaleString()} tokens and keeps ${result.checklist.filter(c => c.kept).length} of ${result.checklist.length} instructions found.`,
          saving: { low: saving * 0.9, high: saving },
          status: rec.status === 'proven' ? 'unvalidated' : rec.status,
          candidate: { model: s.model, systemPrompt: result.rewrite },
          replayable: !!replayProvider(s),
          change: {
            del: [`system prompt: ${result.before.toLocaleString()} tokens`],
            add: [`system prompt: ${result.after.toLocaleString()} tokens`],
          },
        });
        const wrapped = withExplanation({ ...rec, explanation: undefined }, s);
        Object.assign(rec, { explanation: wrapped.explanation });
        s.quality = siteQuality(s, a.recommendations);
        analysis = await save(userId, asm, a);
      }
      return { result, analysis, llm: usage, ...(result.warning ? { warning: result.warning } : {}) };
    },
  };
}

export type CostService = ReturnType<typeof createCostService>;
