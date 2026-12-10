/**
 * Mapping between the legacy `Analysis` document (lib/types.ts, what the UI renders) and the normalised tables
 * (server/db). Pure functions: no I/O.
 *
 * Where a legacy field has no column, it lives in one of the analysis row's jsonb documents (documented here, so the
 * reader in assembler.ts and the writer below stay in step):
 *   analyses.overview          Analysis.overview
 *   analyses.flows             Analysis.graph.flows
 *   analyses.warnings          Analysis.warnings
 *   analyses.llm_usage         Analysis.llm plus { consentSendToLlm } (the per-analysis LLM consent record)
 *   analyses.changes           Analysis.changes
 *   analyses.graph_metrics     { metrics, externalPackages, workspaces } from the static analysis
 *   analyses.pricing_snapshot  { asOf, sites: { [siteId]: { facts, promptTokensEstimated } } }
 *   recommendations.assumptions  the full RecommendationExplanation (problem, proposal, assumptions, risk, confidence ...)
 *   prompts.source             'found' for prompts listed by findPrompts; otherwise the PromptInfo.source of a call site
 *   source_files.language      'manifest' for dependency manifests stored only for the code viewer
 */
import type { Analysis, AnalysisSummary, CallSite, Quality, Recommendation } from '../../lib/types';
import type { CodeAnalysisResult } from '../contracts/analysis';
import type { AnalysisRecord, AnalysisResultsInput, AnalysisStatus, CallSiteInput, FileInput, FindingInput, PromptInput } from '../db';
import type { PipelineResult } from '../engine/pipeline';
import type { SiteFacts } from '../engine/tokenwise/types';

export const MANIFEST_LANGUAGE = 'manifest';
export const FOUND_PROMPT_SOURCE = 'found';

/* ------------------------------------------------------------------ status vocabularies */

/** Job status -> legacy UI status. The UI knows four states; a cancelled job is shown as failed with a reason. */
export function legacyStatus(s: AnalysisStatus): Analysis['status'] {
  return s === 'completed' ? 'done' : s === 'cancelled' ? 'failed' : s;
}

const QUALITY_TO_DB: Record<Quality, 'estimated' | 'testing' | 'validated' | 'inconclusive' | 'failed'> = {
  unvalidated: 'estimated',
  testing: 'testing',
  proven: 'validated',
  inconclusive: 'inconclusive',
  atrisk: 'failed',
};
export const qualityToDb = (q: Quality) => QUALITY_TO_DB[q];
export function qualityFromDb(s: string): Quality {
  switch (s) {
    case 'validated':
      return 'proven';
    case 'failed':
      return 'atrisk';
    case 'testing':
      return 'testing';
    case 'inconclusive':
      return 'inconclusive';
    default:
      return 'unvalidated';
  }
}

/* ------------------------------------------------------------------ repository naming */

export function repoLabel(r: { source: 'github' | 'sample'; owner: string; name: string }): string {
  return r.source === 'sample' ? `sample/${r.name}` : `${r.owner}/${r.name}`;
}

export function toSummary(r: AnalysisRecord): AnalysisSummary {
  return {
    id: r.id,
    repo: repoLabel(r.repository),
    branch: r.branch,
    commit: r.commitSha ?? '',
    status: legacyStatus(r.status),
    createdAt: r.createdAt.toISOString(),
  };
}

/* ------------------------------------------------------------------ call-site ids */

export interface SiteIdentity {
  filePath: string;
  fn: string;
  startLine: number;
  endLine: number;
  api: string;
  model: string;
}

/**
 * Public, human-readable call-site ids (`path#function`, plus `:line` when one function holds several calls).
 * Computed from stored columns only and independent of row order, so the id assigned when saving is exactly the id
 * the reader computes later.
 */
export function siteIds<T extends SiteIdentity>(rows: readonly T[]): string[] {
  const groups = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const k = `${r.filePath}#${r.fn}`;
    const g = groups.get(k);
    if (g) g.push(i);
    else groups.set(k, [i]);
  });
  const out: string[] = new Array<string>(rows.length);
  for (const [base, idx] of groups) {
    if (idx.length === 1) {
      out[idx[0]] = base;
      continue;
    }
    const sorted = [...idx].sort((a, b) => {
      const x = rows[a];
      const y = rows[b];
      return x.startLine - y.startLine || x.endLine - y.endLine || x.api.localeCompare(y.api) || x.model.localeCompare(y.model);
    });
    const used = new Map<string, number>();
    for (const i of sorted) {
      const id = `${base}:${rows[i].startLine}`;
      const n = used.get(id) ?? 0;
      used.set(id, n + 1);
      out[i] = n === 0 ? id : `${id}.${n}`;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ results writer */

export interface SiteExtras {
  facts?: SiteFacts;
  promptTokensEstimated?: boolean;
}

export interface PricingSnapshotDoc {
  asOf: string;
  sites: Record<string, SiteExtras>;
}

export interface LlmUsageDoc {
  used: boolean;
  estimatedTokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  consentSendToLlm: boolean;
}

export interface GraphMetricsDoc {
  metrics: CodeAnalysisResult['metrics'] | null;
  externalPackages: CodeAnalysisResult['externalPackages'];
  workspaces: CodeAnalysisResult['workspaces'];
}

const siteIdentity = (s: CallSite): SiteIdentity => ({
  filePath: s.file,
  fn: s.fn,
  startLine: s.lines[0],
  endLine: s.lines[1],
  api: s.api,
  model: s.model,
});

/**
 * Builds the input of `saveAnalysisResults` from a finished pipeline run. Finding fingerprints are de-duplicated here
 * because a duplicate fingerprint fails the whole (single-transaction) save.
 */
export function toResultsInput(a: Analysis, run: PipelineResult, consentSendToLlm: boolean): AnalysisResultsInput {
  const facts = new Map((run.codeAnalysis?.files ?? []).map(f => [f.path, f]));
  const symbolsOf = (p: string): FileInput['symbols'] =>
    (facts.get(p)?.symbols ?? []).map(s => ({
      name: s.name,
      kind: s.kind,
      startLine: s.startLine,
      endLine: Math.max(s.startLine, s.endLine),
      async: s.async,
      exported: s.exported,
      parent: s.parent ?? null,
    }));

  const files: FileInput[] = [];
  const seen = new Set<string>();
  for (const n of a.graph?.nodes ?? []) {
    const f = facts.get(n.id);
    seen.add(n.id);
    files.push({
      path: n.id,
      language: n.language,
      parser: n.parser ?? f?.parser ?? 'none',
      loc: n.loc,
      contentHash: n.hash,
      layer: n.layer,
      summary: n.summary,
      plain: n.plain,
      summarySource: n.summarySource,
      sideEffects: n.sideEffects,
      inCycle: n.inCycle ?? false,
      isTest: false,
      parseErrors: f?.parseErrors ?? 0,
      skipped: f?.skipped ?? null,
      content: run.sources.get(n.id) ?? null,
      symbols: symbolsOf(n.id),
    });
  }
  for (const t of run.testFiles) {
    if (seen.has(t.path)) continue;
    seen.add(t.path);
    const f = facts.get(t.path);
    files.push({
      path: t.path,
      language: t.language,
      parser: f?.parser ?? 'none',
      loc: t.loc,
      isTest: true,
      parseErrors: f?.parseErrors ?? 0,
      skipped: f?.skipped ?? null,
      content: run.sources.get(t.path) ?? null,
      symbols: symbolsOf(t.path),
    });
  }
  for (const [p, text] of run.sources) {
    if (seen.has(p)) continue;
    seen.add(p);
    files.push({ path: p, language: MANIFEST_LANGUAGE, parser: 'none', loc: text.split('\n').length, skipped: 'not-code', content: text });
  }

  const edges = (run.codeAnalysis?.edges ?? [])
    .filter(e => seen.has(e.from) && (e.to === null || seen.has(e.to)))
    .map(e => ({
      fromPath: e.from,
      toPath: e.to,
      specifier: e.specifier,
      kind: e.kind,
      certainty: e.certainty,
      externalPackage: e.external,
      typeOnly: e.typeOnly,
      line: e.line,
    }));

  const findings: FindingInput[] = [];
  const fingerprints = new Set<string>();
  for (const f of a.findings) {
    if (fingerprints.has(f.id)) continue;
    fingerprints.add(f.id);
    findings.push({
      filePath: f.file,
      ruleId: f.ruleId ?? `ARC-LEGACY-${f.rule}`,
      ruleSlug: f.rule,
      title: f.title,
      severity: f.severity,
      confidence: f.confidence,
      kind: f.kind,
      category: f.category,
      source: f.source,
      startLine: f.lines[0],
      endLine: f.lines[1],
      evidence: f.evidence,
      why: f.why,
      remediation: f.remediation ?? null,
      cwe: f.cwe ?? null,
      fix: f.fix ?? null,
      note: f.note ?? null,
      fingerprint: f.id,
    });
  }

  // Prompts: one row per call-site system prompt (linked from the call site), plus the prompts findPrompts listed.
  const prompts: PromptInput[] = [];
  const publicIds = siteIds(a.callSites.map(siteIdentity));
  const sites: Record<string, SiteExtras> = {};
  const callSites: CallSiteInput[] = a.callSites.map((s, i) => {
    let promptKey: string | null = null;
    if (s.systemPrompt) {
      promptKey = `site:${s.id}`;
      const origin = s.facts?.promptOrigin;
      prompts.push({
        key: promptKey,
        name: (a.prompts ?? []).find(p => p.usedBy === s.id)?.name ?? 'system prompt',
        filePath: origin?.file ?? s.file,
        line: origin?.lines[0] ?? s.lines[0],
        textRedacted: s.systemPrompt.text,
        tokens: s.systemPrompt.tokens,
        static: s.systemPrompt.static,
        source: s.systemPrompt.source,
      });
    }
    sites[publicIds[i]] = { facts: s.facts, promptTokensEstimated: s.systemPrompt?.tokensEstimated };
    return {
      key: s.id,
      filePath: s.file,
      fn: s.fn,
      startLine: s.lines[0],
      endLine: s.lines[1],
      provider: s.provider,
      api: s.api,
      model: s.model,
      modelResolved: s.modelResolved,
      inLoop: s.inLoop,
      maxTokens: s.maxTokens,
      streaming: s.streaming,
      tools: s.tools,
      hasTimeout: s.hasTimeout,
      hasRetry: s.hasRetry,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      outputTokensSource: s.outputTokensSource,
      callsPerMonth: s.callsPerMonth,
      callsSource: s.callsSource,
      costBasis: s.callsSource === 'usage' ? 'measured' : 'estimated',
      monthlyCostUsd: s.monthlyCostUsd ?? null,
      flags: s.flags,
      quality: s.quality,
      promptKey,
    };
  });
  for (const p of a.prompts ?? []) {
    prompts.push({
      key: `found:${p.id}`,
      name: p.name,
      filePath: p.file,
      line: p.line,
      textRedacted: p.text,
      tokens: p.tokens,
      static: true,
      source: FOUND_PROMPT_SOURCE,
    });
  }

  const siteKeys = new Set(callSites.map(c => c.key));
  const recommendations = a.recommendations
    .filter(r => siteKeys.has(r.siteId))
    .map(r => recommendationInput(r))
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const pricingSnapshot: PricingSnapshotDoc = { asOf: a.pricingAsOf, sites };
  const llmUsage: LlmUsageDoc = { ...a.llm, consentSendToLlm };
  const graphMetrics: GraphMetricsDoc = {
    metrics: run.codeAnalysis?.metrics ?? null,
    externalPackages: run.codeAnalysis?.externalPackages ?? [],
    workspaces: run.codeAnalysis?.workspaces ?? [],
  };
  return {
    commitSha: a.commit || null,
    overview: a.overview,
    graphMetrics,
    flows: a.graph?.flows ?? [],
    warnings: a.warnings,
    llmUsage,
    pricingSnapshot,
    changes: a.changes,
    files,
    edges,
    findings,
    prompts,
    callSites,
    recommendations,
  };
}

type RecInput = AnalysisResultsInput['recommendations'][number];

export function recommendationInput(r: Recommendation, callSiteKey: string = r.siteId): RecInput | null {
  return {
    callSiteKey,
    kind: r.kind,
    title: r.title,
    detail: r.detail,
    savingLow: r.saving?.low ?? null,
    savingHigh: r.saving?.high ?? null,
    assumptions: r.explanation ?? null,
    qualityRisk: r.qualityRisk,
    confidence: r.explanation?.confidence.level ?? null,
    status: qualityToDb(r.status),
    change: r.change,
    candidate: r.candidate ?? null,
    replayable: r.replayable,
  };
}

/* ------------------------------------------------------------------ jsonb readers (defensive: stored as unknown) */

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function readConsent(llmUsage: unknown): boolean {
  return isRecord(llmUsage) && llmUsage.consentSendToLlm === true;
}
