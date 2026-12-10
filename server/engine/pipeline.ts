// Analysis pipeline: clone → parse → map → (explain | risk | cost) → assemble.
//
// Produces the legacy `Analysis` document the UI renders, plus the full static-analysis result (certainty, cycles,
// parser per file) for persistence. Persistence itself is the caller's job (server/services/analysisJob.ts).
//
// Privacy rules enforced here:
//  - No source reaches an LLM unless the caller passes an available `llm`. The default is NullLlm: the consent decision
//    (server key configured AND the user opted in for this analysis) belongs to the caller.
//  - Everything that may reach a model goes through redactForLlm first (file text for explanations and review prompts).
//  - Call-site and prompt text is redacted (redactForLlm) before it leaves this function; raw call arguments are never kept.
import { randomUUID } from 'node:crypto';
import type { Analysis, Stage } from '../../lib/types';
import { siteQuality } from '../../lib/savings';
import type { CodeAnalysisResult } from '../contracts/analysis';
import { redactDeep, redactForLlm } from '../security/redact';
import { analyzeFiles } from './analysis';
import { detectFrameworks, estimateExplainTokens, llmExplain, structureFlows, structureOverview, structureSummary } from './explain';
import { NullLlm, type Llm } from './llm';
import { buildStructure, initCodeAnalysis, layerOf } from './parse';
import { osvFindings } from './risk/osv';
import { reviewFiles } from './risk/review';
import { redactSecrets, runRules, verifyFindings } from './risk/rules';
import type { RepoSource } from './source';
import { computeFlags, recommend, redundantPairs } from './tokenwise/analyzers';
import { detectCallSites, findPrompts } from './tokenwise/detect';
import { costPerCall, pricingAsOf } from './tokenwise/pricing';

export const STAGES: [Stage['key'], string][] = [
  ['clone', 'Cloning repository'],
  ['parse', 'Parsing code'],
  ['map', 'Mapping structure'],
  ['explain', 'Explaining modules'],
  ['risk', 'Scanning for risks'],
  ['cost', 'Finding AI calls'],
  ['assemble', 'Assembling the map'],
];

export const initialStages = (): Stage[] => STAGES.map(([key, label]) => ({ key, label, status: 'pending' }));

export function newAnalysis(repo: string, branch: string, source: Analysis['source'], ownerId = 'test', id?: string): Analysis {
  return {
    // 16 hex chars: not guessable, since ids appear in URLs (the database layer supplies a UUID instead)
    id: id ?? randomUUID().replace(/-/g, '').slice(0, 16),
    ownerId,
    repo,
    branch,
    commit: '',
    status: 'queued',
    createdAt: new Date().toISOString(),
    source,
    stages: initialStages(),
    overview: null,
    graph: null,
    findings: [],
    feedback: {},
    callSites: [],
    recommendations: [],
    validations: [],
    ledger: [],
    usageImports: [],
    pricingAsOf: pricingAsOf(),
    llm: { used: false, estimatedTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: null },
    changes: null,
    warnings: [],
  };
}

export interface PipelineDeps {
  load: () => Promise<RepoSource>;
  save: (a: Analysis) => Promise<void>;
  emit: () => void;
  previous?: Analysis | null;
  feedback?: Analysis['feedback'];
  /** Model used for explanations and AI review. Defaults to NullLlm: nothing is sent unless the caller decided so. */
  llm?: Llm;
  fetchImpl?: typeof fetch;
  maxLlmFiles?: number;
  /** Stores a redacted copy of the source for the code viewer. */
  saveSources?: (files: Map<string, string>) => Promise<void>;
  /** Cancellation / timeout / shutdown. Checked between stages; an aborted run stops with the abort reason. */
  signal?: AbortSignal;
}

export interface PipelineResult {
  /** Full static-analysis result (certainty, cycles, parser per file). Null when the run failed before parsing. */
  codeAnalysis: CodeAnalysisResult | null;
  /** Secret-masked source text by path (code files and manifests), for the code viewer. */
  sources: Map<string, string>;
  /** Test files of the snapshot (they are not graph nodes but are persisted with their facts). */
  testFiles: { path: string; language: string; loc: number }[];
  /** The error that stopped the run, if any (the analysis is then marked failed). */
  error?: unknown;
}

/** tsconfig/jsconfig/package.json/pnpm-workspace text, so the resolver understands paths, baseUrl and workspaces. */
async function configFilesOf(src: RepoSource): Promise<{ path: string; text: string }[]> {
  const out = new Map<string, string>();
  for (const m of src.manifests) if (/(^|\/)package\.json$/.test(m.path)) out.set(m.path, m.text);
  const dirs = new Set<string>(['']);
  for (const p of out.keys()) dirs.add(p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
  for (const dir of dirs) {
    for (const name of ['tsconfig.json', 'jsconfig.json', 'tsconfig.base.json', 'pnpm-workspace.yaml']) {
      const p = `${dir}${name}`;
      if (out.has(p)) continue;
      const text = await src.readText(p).catch(() => null);
      if (text != null) out.set(p, text);
    }
  }
  return [...out].map(([path, text]) => ({ path, text }));
}

export async function runPipeline(a: Analysis, deps: PipelineDeps): Promise<PipelineResult> {
  const llm = deps.llm ?? new NullLlm();
  const usage = { inputTokens: 0, outputTokens: 0 };
  const out: PipelineResult = { codeAnalysis: null, sources: new Map(), testFiles: [] };
  const stage = (k: Stage['key']) => a.stages.find(s => s.key === k)!;
  const checkpoint = () => {
    if (deps.signal?.aborted) {
      const r: unknown = deps.signal.reason;
      throw r instanceof Error ? r : new Error('Analysis stopped.');
    }
  };
  const start = async (k: Stage['key']) => {
    checkpoint();
    Object.assign(stage(k), { status: 'running', startedAt: Date.now() });
    deps.emit();
  };
  const finish = async (k: Stage['key'], count?: string, status: Stage['status'] = 'done') => {
    Object.assign(stage(k), { status, count, endedAt: Date.now() });
    await deps.save(a);
    deps.emit();
  };
  a.status = 'running';
  let src: RepoSource | null = null;
  try {
    await start('clone');
    src = await deps.load();
    a.commit = src.commit;
    a.branch = src.branch;
    await finish('clone', `${src.files.length.toLocaleString()} code files`);

    await start('parse');
    await initCodeAnalysis();
    const configFiles = await configFilesOf(src);
    const structure = buildStructure(src.files, configFiles);
    // The full result (certainty, cycles, parser) is persisted; buildStructure keeps the legacy shape the UI renders.
    // This parses the snapshot a second time: parse.ts does not expose its CodeAnalysisResult (owned by another workstream).
    out.codeAnalysis = analyzeFiles(
      src.files.map(f => ({ path: f.path, text: f.text })),
      { configFiles },
    );
    const fnCount = [...structure.functions.values()].reduce((n, f) => n + f.length, 0);
    await finish('parse', `${fnCount.toLocaleString()} functions`);

    await start('map');
    const sites = await detectCallSites({ files: src.files, structure, readText: src.readText });
    const aiFiles = new Set(sites.map(s => s.file));
    const byPath = new Map(src.files.map(f => [f.path, f]));
    for (const n of structure.nodes) {
      if (aiFiles.has(n.id) && !n.sideEffects.includes('llm')) n.sideEffects.push('llm');
      n.layer = layerOf(byPath.get(n.id)!, n.sideEffects, aiFiles.has(n.id));
      Object.assign(n, structureSummary(n, structure.edges));
    }
    const frameworks = detectFrameworks(src.manifests, new Set([...structure.packages.values()].flat()));
    const langs = new Map<string, number>();
    for (const n of structure.nodes) langs.set(n.language, (langs.get(n.language) ?? 0) + 1);
    a.overview = {
      description: structureOverview(a.repo, structure.nodes, frameworks, sites.length),
      languages: [...langs].map(([name, files]) => ({ name, files })).sort((x, y) => y.files - x.files),
      frameworks,
      fileCount: structure.nodes.length,
      loc: structure.nodes.reduce((s, n) => s + n.loc, 0),
    };
    a.graph = { nodes: structure.nodes, edges: structure.edges, flows: structureFlows(structure.nodes, structure.edges) };
    out.testFiles = src.files.filter(f => f.isTest).map(f => ({ path: f.path, language: f.language, loc: f.text.split('\n').length }));
    const cycles = out.codeAnalysis.metrics.cycles.length;
    if (cycles > 0) a.warnings.push(`${cycles} import cycle${cycles === 1 ? '' : 's'} found between files (marked in the map).`);
    if (deps.previous?.graph) {
      const prev = new Map(deps.previous.graph.nodes.map(n => [n.id, n]));
      const cur = new Set(structure.nodes.map(n => n.id));
      a.changes = {
        since: deps.previous.commit || deps.previous.createdAt,
        added: structure.nodes.filter(n => !prev.has(n.id)).map(n => n.id),
        removed: [...prev.keys()].filter(id => !cur.has(id)),
        modified: structure.nodes.filter(n => prev.has(n.id) && prev.get(n.id)!.hash !== n.hash).map(n => n.id),
      };
    }
    await finish('map', `${structure.nodes.length} modules, ${structure.edges.length} links`);

    const fileText = new Map(src.files.map(f => [f.path, f.text]));
    for (const m of src.manifests) fileText.set(m.path, m.text);
    out.sources = new Map([...fileText].map(([p, t]) => [p, redactSecrets(t)]));
    await deps.saveSources?.(out.sources);
    // The only copy of the source that may reach a model: every credential replaced by a tag (line count preserved).
    const llmText = llm.available ? new Map([...fileText].map(([p, t]) => [p, redactForLlm(t)])) : new Map<string, string>();

    const explain = async () => {
      await start('explain');
      if (!llm.available) {
        await finish('explain', 'from code structure (AI provider not enabled for this analysis)', 'skipped');
        return;
      }
      // Incremental: reuse summaries for files whose content did not change
      const prev = new Map((deps.previous?.graph?.nodes ?? []).map(n => [n.id, n]));
      const todo = a.graph!.nodes.filter(n => {
        const p = prev.get(n.id);
        if (p && p.hash === n.hash && p.summarySource === 'llm') {
          n.summary = p.summary;
          n.plain = p.plain;
          n.summarySource = 'llm';
          return false;
        }
        return true;
      });
      a.llm.estimatedTokens = estimateExplainTokens(todo, llmText, deps.maxLlmFiles ?? 300);
      stage('explain').count = `about ${Math.round(a.llm.estimatedTokens / 1000)}k tokens estimated`;
      deps.emit();
      const r = await llmExplain({
        llm,
        usage,
        repo: a.repo,
        nodes: todo,
        edges: a.graph!.edges,
        files: llmText,
        maxFiles: deps.maxLlmFiles ?? 300,
        onProgress: (d, t) => {
          stage('explain').count = `${d} of ${t} files`;
          deps.emit();
        },
      });
      if (r.description) a.overview!.description = r.description;
      if (r.flows) a.graph!.flows = r.flows;
      a.llm.used = true;
      const target = Math.min(todo.length, deps.maxLlmFiles ?? 300);
      const explained = todo.filter(n => n.summarySource === 'llm').length;
      if (explained < target)
        a.warnings.push(
          `AI explanations are missing for ${target - explained} of ${target} files (the model failed or skipped them); those files show structural summaries.`,
        );
      await finish('explain', `${a.graph!.nodes.filter(n => n.summarySource === 'llm').length} summaries`);
    };

    const cost = async () => {
      await start('cost');
      const pairs = redundantPairs(sites);
      computeFlags(sites, pairs);
      a.recommendations = recommend(sites, pairs, p => fileText.get(p)).map(r => ({
        ...r,
        change: redactDeep(r.change),
        explanation: redactDeep(r.explanation),
      }));
      // Audit S-6: prompt text is redacted and raw call arguments are dropped before anything is stored or shown.
      a.callSites = sites.map(s => {
        const { argsText: _drop, ...rest } = s;
        void _drop;
        return {
          ...rest,
          systemPrompt: s.systemPrompt ? { ...s.systemPrompt, text: redactForLlm(s.systemPrompt.text) } : null,
          facts: redactDeep(s.facts),
          quality: 'unvalidated' as const,
        };
      });
      for (const s of a.callSites) s.quality = siteQuality(s, a.recommendations);
      a.prompts = findPrompts(src!.files, sites).map(p => ({ ...p, text: redactForLlm(p.text) }));
      await finish('cost', `${sites.length} call site${sites.length === 1 ? '' : 's'}`);
    };

    const risk = async () => {
      await start('risk');
      const rules = runRules({ files: src!.files, structure, nodes: structure.nodes, edges: structure.edges, sites });
      const [osv, reviewed] = await Promise.all([
        osvFindings(src!.manifests, deps.fetchImpl),
        reviewFiles({ llm, usage, nodes: structure.nodes, edges: structure.edges, files: llmText, ruleFindings: rules }),
      ]);
      if (osv.warning) a.warnings.push(osv.warning);
      a.warnings.push(...reviewed.warnings); // audit C-6: model failures are visible, not swallowed
      const all = [...rules, ...osv.findings, ...reviewed.findings];
      // dedupe by id, then verify every citation
      const unique = [...new Map(all.map(f => [f.id, f])).values()];
      const { kept, dropped } = verifyFindings(unique, fileText);
      if (dropped)
        a.warnings.push(`${dropped} finding${dropped > 1 ? 's were' : ' was'} dropped because the cited lines did not match the code.`);
      a.findings = kept;
      a.feedback = Object.fromEntries(Object.entries(deps.feedback ?? {}).filter(([id]) => kept.some(f => f.id === id)));
      await finish('risk', `${kept.length} finding${kept.length === 1 ? '' : 's'}`);
    };

    const results = await Promise.allSettled([explain(), risk(), cost()]);
    checkpoint();
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        const key = (['explain', 'risk', 'cost'] as const)[i];
        Object.assign(stage(key), { status: 'failed', count: String((r.reason as Error).message).slice(0, 120) });
        a.warnings.push(`${stage(key).label} failed: ${(r.reason as Error).message}`);
      }
    });

    await start('assemble');
    validateGraph(a);
    a.llm.inputTokens = usage.inputTokens;
    a.llm.outputTokens = usage.outputTokens;
    const deep = llm.modelFor('deep');
    a.llm.costUsd = a.llm.used && deep ? costPerCall(deep, usage.inputTokens, usage.outputTokens) : a.llm.used ? null : 0;
    a.status = 'done';
    await finish('assemble', 'ready');
  } catch (e) {
    a.status = 'failed';
    a.error = (e as Error).message;
    out.error = e;
    for (const s of a.stages) if (s.status === 'running') s.status = 'failed';
    try {
      await deps.save(a);
    } catch {
      /* the original error is what matters; the caller records it */
    }
    deps.emit();
  } finally {
    await src?.cleanup();
  }
  return out;
}

/** Structural checks on the assembled graph: every edge and flow step points at a node. */
export function validateGraph(a: Analysis) {
  if (!a.graph) return;
  const ids = new Set(a.graph.nodes.map(n => n.id));
  if (ids.size !== a.graph.nodes.length) throw new Error('Graph has duplicate node ids');
  a.graph.edges = a.graph.edges.filter(e => ids.has(e.from) && ids.has(e.to));
  a.graph.flows = a.graph.flows.map(f => ({ ...f, steps: f.steps.filter(s => ids.has(s)) })).filter(f => f.steps.length > 1);
}
