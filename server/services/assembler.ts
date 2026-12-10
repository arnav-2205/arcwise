/**
 * Builds the legacy `Analysis` document (lib/types.ts) that the current UI renders, from the normalised tables.
 * Ownership is checked first (`analyses.getForUser`); every following query is scoped to that analysis id.
 */
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type {
  Analysis,
  CallSite,
  Diff,
  Finding,
  FeedbackStatus,
  Flow,
  FunctionInfo,
  GraphEdge,
  GraphNode,
  LedgerEntry,
  PromptInfo,
  Recommendation,
  Stage,
  ValidationReport,
} from '../../lib/types';
import type { AnalysisDetail, DataLayer } from '../db';
import { codeSymbols, dependencyEdges, evaluationExperiments, sourceFiles } from '../db/schema';
import { initialStages } from '../engine/pipeline';
import { priceStatus, pricingAsOf } from '../engine/tokenwise/pricing';
import type { RecommendationExplanation, SiteFacts } from '../engine/tokenwise/types';
import {
  FOUND_PROMPT_SOURCE,
  isRecord,
  legacyStatus,
  MANIFEST_LANGUAGE,
  qualityFromDb,
  repoLabel,
  siteIds,
  type PricingSnapshotDoc,
} from './legacyMap';

/** Index from public ids to row ids, for writes that start from the legacy document. */
export interface AnalysisIndex {
  detail: AnalysisDetail;
  /** public call-site id -> llm_call_sites.id */
  siteRowIds: Map<string, string>;
  /** recommendation id (row id) -> call-site row id */
  recSiteRowIds: Map<string, string>;
}

const CERTAINTY_RANK: Record<string, number> = { resolved: 0, heuristic: 1, unresolved: 2 };
const asCertainty = (s: string): GraphEdge['certainty'] => (s === 'resolved' || s === 'heuristic' || s === 'unresolved' ? s : undefined);
const asDiff = (v: unknown): Diff =>
  isRecord(v) && Array.isArray(v.del) && Array.isArray(v.add) ? { del: v.del.map(String), add: v.add.map(String) } : { del: [], add: [] };
const asQuality = (q: string): CallSite['quality'] =>
  q === 'proven' || q === 'testing' || q === 'atrisk' || q === 'inconclusive' ? q : 'unvalidated';
const asStringArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Graph nodes (non-test code files) of one analysis, with their functions. The caller has checked ownership. */
export async function loadGraphNodes(data: DataLayer, analysisId: string): Promise<{ nodes: GraphNode[]; testPaths: Set<string> }> {
  const db = data.handle.db;
  const files = await db
    .select({
      id: sourceFiles.id,
      path: sourceFiles.path,
      language: sourceFiles.language,
      parser: sourceFiles.parser,
      loc: sourceFiles.loc,
      contentHash: sourceFiles.contentHash,
      layer: sourceFiles.layer,
      summary: sourceFiles.summary,
      plain: sourceFiles.plain,
      summarySource: sourceFiles.summarySource,
      sideEffects: sourceFiles.sideEffects,
      inCycle: sourceFiles.inCycle,
      isTest: sourceFiles.isTest,
    })
    .from(sourceFiles)
    .where(eq(sourceFiles.analysisId, analysisId))
    .orderBy(asc(sourceFiles.path));
  const symbols = await db
    .select({
      fileId: codeSymbols.fileId,
      name: codeSymbols.name,
      kind: codeSymbols.kind,
      startLine: codeSymbols.startLine,
      endLine: codeSymbols.endLine,
      isAsync: codeSymbols.isAsync,
      isExported: codeSymbols.isExported,
    })
    .from(codeSymbols)
    .innerJoin(sourceFiles, eq(sourceFiles.id, codeSymbols.fileId))
    .where(eq(sourceFiles.analysisId, analysisId));
  const fns = new Map<string, FunctionInfo[]>();
  for (const s of symbols) {
    if (s.kind !== 'function' && s.kind !== 'method') continue;
    const list = fns.get(s.fileId) ?? [];
    list.push({ name: s.name, lines: [s.startLine, Math.max(s.startLine, s.endLine)], async: s.isAsync, exported: s.isExported });
    fns.set(s.fileId, list);
  }
  const nodes: GraphNode[] = [];
  const testPaths = new Set<string>();
  for (const f of files) {
    if (f.isTest) {
      testPaths.add(f.path);
      continue;
    }
    if (f.language === MANIFEST_LANGUAGE) continue;
    const layer = f.layer;
    nodes.push({
      id: f.path,
      name: f.path.slice(f.path.lastIndexOf('/') + 1),
      file: f.path,
      language: f.language,
      layer: layer === 'interface' || layer === 'ai' || layer === 'data' || layer === 'config' ? layer : 'service',
      loc: f.loc,
      functions: (fns.get(f.id) ?? []).sort((a, b) => a.lines[0] - b.lines[0] || a.lines[1] - b.lines[1]),
      sideEffects: f.sideEffects.filter(
        (x): x is GraphNode['sideEffects'][number] => x === 'llm' || x === 'network' || x === 'database' || x === 'filesystem',
      ),
      summary: f.summary ?? '',
      plain: f.plain ?? '',
      summarySource: f.summarySource === 'llm' ? 'llm' : 'structure',
      hash: f.contentHash ?? '',
      parser:
        f.parser === 'typescript-ast' || f.parser === 'tree-sitter' || f.parser === 'heuristic' || f.parser === 'none'
          ? f.parser
          : undefined,
      inCycle: f.inCycle,
    });
  }
  return { nodes, testPaths };
}

/** Legacy graph edges: internal file-to-file imports between non-test files, one per pair (strongest certainty). */
async function loadGraphEdges(data: DataLayer, analysisId: string, nodeIds: Set<string>): Promise<GraphEdge[]> {
  const from = alias(sourceFiles, 'from_file');
  const to = alias(sourceFiles, 'to_file');
  const rows = await data.handle.db
    .select({
      from: from.path,
      to: to.path,
      kind: dependencyEdges.kind,
      certainty: dependencyEdges.certainty,
      typeOnly: dependencyEdges.typeOnly,
      line: dependencyEdges.line,
    })
    .from(dependencyEdges)
    .innerJoin(from, eq(from.id, dependencyEdges.fromFileId))
    .innerJoin(to, eq(to.id, dependencyEdges.toFileId))
    .where(and(eq(dependencyEdges.analysisId, analysisId), isNotNull(dependencyEdges.toFileId)))
    .orderBy(asc(from.path), asc(dependencyEdges.line), asc(dependencyEdges.id));
  const byKey = new Map<string, GraphEdge>();
  const edges: GraphEdge[] = [];
  for (const e of rows) {
    if (e.from === e.to || !nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    const key = `${e.from}>${e.to}`;
    const prev = byKey.get(key);
    if (!prev) {
      const edge: GraphEdge = {
        from: e.from,
        to: e.to,
        type: 'imports',
        certainty: asCertainty(e.certainty),
        kind: e.kind as GraphEdge['kind'],
        typeOnly: e.typeOnly,
        line: e.line,
      };
      byKey.set(key, edge);
      edges.push(edge);
    } else {
      if ((CERTAINTY_RANK[e.certainty] ?? 2) < (CERTAINTY_RANK[prev.certainty ?? 'resolved'] ?? 0))
        prev.certainty = asCertainty(e.certainty);
      prev.typeOnly = (prev.typeOnly ?? false) && e.typeOnly;
    }
  }
  return edges;
}

async function loadFindings(data: DataLayer, userId: string, analysisId: string) {
  const items: Awaited<ReturnType<DataLayer['readers']['listFindings']>>['items'] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await data.readers.listFindings(userId, analysisId, { limit: 100, offset });
    items.push(...page.items);
    if (page.items.length < 100 || items.length >= page.total) break;
  }
  return items;
}

/** Validation reports stored by the evaluation service (details.report), newest first, per recommendation. */
async function loadReports(data: DataLayer, recIds: string[]): Promise<{ recId: string; report: ValidationReport; createdAt: Date }[]> {
  if (!recIds.length) return [];
  const rows = await data.handle.db
    .select({
      id: evaluationExperiments.id,
      recommendationId: evaluationExperiments.recommendationId,
      details: evaluationExperiments.details,
      createdAt: evaluationExperiments.createdAt,
    })
    .from(evaluationExperiments)
    .where(and(inArray(evaluationExperiments.recommendationId, recIds), eq(evaluationExperiments.status, 'completed')))
    .orderBy(asc(evaluationExperiments.createdAt));
  const out: { recId: string; report: ValidationReport; createdAt: Date }[] = [];
  for (const r of rows) {
    const rep = isRecord(r.details) ? r.details.report : null;
    if (isRecord(rep))
      out.push({ recId: r.recommendationId, report: { ...(rep as unknown as ValidationReport), id: r.id }, createdAt: r.createdAt });
  }
  return out;
}

export interface Assembled {
  analysis: Analysis;
  index: AnalysisIndex;
}

/** Null when the analysis does not exist or belongs to someone else. */
export async function assembleAnalysis(data: DataLayer, userId: string, analysisId: string): Promise<Assembled | null> {
  const d = await data.analyses.getForUser(userId, analysisId);
  if (!d) return null;

  const { nodes } = await loadGraphNodes(data, d.id);
  const nodeIds = new Set(nodes.map(n => n.id));
  const edges = nodes.length ? await loadGraphEdges(data, d.id, nodeIds) : [];
  const [findingRows, siteRows, promptRows, recRows, usage] = await Promise.all([
    loadFindings(data, userId, d.id),
    data.readers.listCallSites(userId, d.id),
    data.readers.listPrompts(userId, d.id),
    data.readers.listRecommendations(userId, d.id),
    data.userData.listUsageImports(userId, d.id),
  ]);

  const snapshot: PricingSnapshotDoc | null = isRecord(d.pricingSnapshot) ? (d.pricingSnapshot as unknown as PricingSnapshotDoc) : null;
  const extras = isRecord(snapshot?.sites) ? snapshot!.sites : {};

  /* findings + feedback */
  const feedback: Record<string, FeedbackStatus> = {};
  const findings: Finding[] = findingRows.map(f => {
    if (f.feedback) feedback[f.fingerprint] = f.feedback;
    const fix = f.fix == null ? undefined : asDiff(f.fix);
    return {
      id: f.fingerprint,
      rule: f.ruleSlug ?? f.ruleId,
      ruleId: f.ruleId,
      title: f.title,
      severity: (['critical', 'high', 'medium', 'low'] as const).find(s => s === f.severity) ?? 'low',
      confidence: (['high', 'medium', 'low'] as const).find(s => s === f.confidence) ?? 'low',
      category: f.category,
      source: f.source,
      kind: f.kind,
      file: f.filePath,
      lines: [f.startLine, f.endLine],
      evidence: f.evidence,
      why: f.why,
      ...(fix ? { fix } : {}),
      ...(f.note ? { note: f.note } : {}),
      ...(f.remediation ? { remediation: f.remediation } : {}),
      ...(f.cwe ? { cwe: f.cwe } : {}),
    };
  });

  /* call sites and their prompts */
  const promptById = new Map(promptRows.map(p => [p.id, p]));
  const publicIds = siteIds(siteRows);
  const siteRowIds = new Map<string, string>();
  const publicOfRow = new Map<string, string>();
  const callSites: CallSite[] = siteRows.map((s, i) => {
    const id = publicIds[i];
    siteRowIds.set(id, s.id);
    publicOfRow.set(s.id, id);
    const p = s.promptId ? promptById.get(s.promptId) : undefined;
    const x = isRecord(extras[id]) ? extras[id] : {};
    const systemPrompt: PromptInfo | null = p
      ? {
          text: p.textRedacted,
          tokens: p.tokens,
          tokensEstimated: typeof x.promptTokensEstimated === 'boolean' ? x.promptTokensEstimated : true,
          source: p.source,
          static: p.isStatic,
        }
      : null;
    const facts = isRecord(x.facts) ? (x.facts as unknown as SiteFacts) : undefined;
    return {
      ...(facts ? { facts } : {}),
      id,
      file: s.filePath,
      fn: s.fn,
      lines: [s.startLine, s.endLine],
      provider: s.provider,
      api: s.api,
      model: s.model,
      priceStatus: priceStatus(s.model),
      modelResolved: (['literal', 'constant', 'env-default', 'dynamic'] as const).find(m => m === s.modelResolved) ?? 'dynamic',
      inLoop: s.inLoop,
      maxTokens: s.maxTokens,
      streaming: s.streaming,
      tools: s.tools,
      hasTimeout: s.hasTimeout,
      hasRetry: s.hasRetry,
      systemPrompt,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      outputTokensSource: s.outputTokensSource === 'max-tokens' || s.outputTokensSource === 'usage' ? s.outputTokensSource : 'task-guess',
      callsPerMonth: s.callsPerMonth,
      callsSource: s.callsSource === 'user' || s.callsSource === 'usage' ? s.callsSource : 'default',
      monthlyCostUsd: s.monthlyCostUsd,
      flags: s.flags,
      // Call-site quality is stored in the legacy vocabulary (it is derived from the recommendations anyway).
      quality: asQuality(s.quality),
    };
  });

  const sitePromptText = new Map<string, string>();
  for (const c of callSites) if (c.systemPrompt) sitePromptText.set(c.systemPrompt.text.trim().slice(0, 200), c.id);
  const prompts = promptRows
    .filter(p => p.source === FOUND_PROMPT_SOURCE)
    .map(p => ({
      id: `${p.filePath}:${p.line}`,
      name: p.name,
      file: p.filePath,
      line: p.line,
      text: p.textRedacted,
      tokens: p.tokens,
      usedBy: sitePromptText.get(p.textRedacted.trim().slice(0, 200)) ?? null,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  /* recommendations, validations, ledger */
  const reports = await loadReports(
    data,
    recRows.map(r => r.id),
  );
  const latestReport = new Map<string, ValidationReport>();
  for (const r of reports) latestReport.set(r.recId, r.report);
  const recSiteRowIds = new Map<string, string>();
  const recommendations: Recommendation[] = recRows.map(r => {
    recSiteRowIds.set(r.id, r.callSiteId);
    const explanation = isRecord(r.assumptions) ? (r.assumptions as unknown as RecommendationExplanation) : undefined;
    const candidate = isRecord(r.candidate) ? (r.candidate as Recommendation['candidate']) : undefined;
    const report = latestReport.get(r.id);
    return {
      ...(explanation ? { explanation } : {}),
      id: r.id,
      siteId: publicOfRow.get(r.callSiteId) ?? r.callSiteId,
      kind: r.kind as Recommendation['kind'],
      title: r.title,
      detail: r.detail,
      saving: r.savingLow != null && r.savingHigh != null ? { low: r.savingLow, high: r.savingHigh } : null,
      qualityRisk: r.qualityRisk === 'low' || r.qualityRisk === 'high' ? r.qualityRisk : 'medium',
      status: qualityFromDb(r.status),
      change: asDiff(r.change),
      ...(candidate ? { candidate } : {}),
      replayable: r.replayable,
      ...(report ? { validationId: report.id } : {}),
    };
  });
  const validations = reports.map(r => r.report);
  const recById = new Map(recommendations.map(r => [r.id, r]));
  const ledger: LedgerEntry[] = reports
    .filter(r => r.report.passed && latestReport.get(r.recId)?.id === r.report.id)
    .map(r => ({
      id: r.report.id.slice(0, 8),
      recId: r.recId,
      siteId: recById.get(r.recId)?.siteId ?? r.report.siteId,
      title: recById.get(r.recId)?.title ?? '',
      monthlySaving: r.report.monthlySaving,
      validationId: r.report.id,
      createdAt: r.createdAt.toISOString(),
    }));

  const llm = isRecord(d.llmUsage) ? d.llmUsage : {};
  const num = (v: unknown, def = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : def);
  const stages = Array.isArray(d.stages) && d.stages.length ? (d.stages as Stage[]) : initialStages();
  const repo = repoLabel(d.repository);
  const flows = Array.isArray(d.flows) ? (d.flows as Flow[]) : [];
  const done = d.status === 'completed';

  const analysis: Analysis = {
    id: d.id,
    ownerId: d.userId,
    repo,
    branch: d.branch,
    commit: d.commitSha ?? '',
    status: legacyStatus(d.status),
    createdAt: d.createdAt.toISOString(),
    source: d.repository.source === 'sample' ? 'fixture' : 'github',
    ...(d.status === 'failed' || d.status === 'cancelled'
      ? { error: d.status === 'cancelled' ? 'The analysis was cancelled.' : (d.errorMessage ?? 'The analysis failed.') }
      : {}),
    stages,
    overview: isRecord(d.overview) ? (d.overview as unknown as Analysis['overview']) : null,
    graph: done || nodes.length ? { nodes, edges, flows } : null,
    findings,
    feedback,
    callSites,
    prompts,
    recommendations,
    validations,
    ledger,
    usageImports: usage.map(u => ({ name: u.name, format: u.format, rows: u.rows, importedAt: u.importedAt.toISOString() })),
    pricingAsOf: typeof snapshot?.asOf === 'string' ? snapshot.asOf : pricingAsOf(),
    llm: {
      used: llm.used === true,
      estimatedTokens: num(llm.estimatedTokens),
      inputTokens: num(llm.inputTokens),
      outputTokens: num(llm.outputTokens),
      costUsd: llm.costUsd === null ? null : num(llm.costUsd),
    },
    changes: isRecord(d.changes) ? (d.changes as unknown as Analysis['changes']) : null,
    warnings: asStringArray(d.warnings),
  };
  return { analysis, index: { detail: d, siteRowIds, recSiteRowIds } };
}
