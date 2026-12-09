// Structural extraction: functions, imports, layers and side effects per file.
// Compatibility layer: the parsing itself is done by server/engine/analysis (TypeScript Compiler API for JS/TS,
// tree-sitter for Python with a heuristic fallback). The exports and shapes below are what the pipeline, the risk rules
// and the LLM-call detector already use; buildStructure stays synchronous.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Certainty } from '../contracts/analysis';
import type { FunctionInfo, GraphEdge, GraphNode, Layer, SideEffect } from '../../lib/types';
import { analyzeFile, analyzeRepository, initCodeAnalysis as initAnalysis } from './analysis/analyze';
import { resolveImportLegacy } from './analysis/resolve';
import type { AnalysisInput } from './analysis/types';
import type { SourceFile } from './source';

/**
 * Loads the WASM Python parser (web-tree-sitter). Call once at start-up of an analysis; until it has run (or if it fails)
 * Python files are parsed by the heuristic fallback and their nodes carry parser: 'heuristic'. Never throws.
 */
export async function initCodeAnalysis(): Promise<boolean> {
  return initAnalysis();
}

const asInput = (f: SourceFile): AnalysisInput => ({ path: f.path, text: f.text });

/** Functions AND class methods with accurate line ranges. Classes themselves are not listed. */
export function extractFunctions(file: SourceFile): FunctionInfo[] {
  return functionsFromFacts(analyzeFile(asInput(file)).facts.symbols);
}

function functionsFromFacts(
  symbols: { name: string; kind: string; startLine: number; endLine: number; async: boolean; exported: boolean }[],
): FunctionInfo[] {
  return symbols
    .filter(s => s.kind === 'function' || s.kind === 'method')
    .map(s => ({
      name: s.name,
      lines: [s.startLine, Math.max(s.startLine, s.endLine)] as [number, number],
      async: s.async,
      exported: s.exported,
    }))
    .sort((a, b) => a.lines[0] - b.lines[0] || a.lines[1] - b.lines[1]);
}

/** Innermost function containing a line, or "<module>". */
export function enclosingFunction(fns: FunctionInfo[], line: number): FunctionInfo | null {
  let best: FunctionInfo | null = null;
  for (const f of fns) if (f.lines[0] <= line && line <= f.lines[1] && (!best || f.lines[0] >= best.lines[0])) best = f;
  return best;
}

export interface ImportInfo {
  spec: string;
  names: string[];
  line: number;
}

function importsFromFacts(
  imports: { specifier: string; names: string[]; line: number; literal: boolean }[],
  locals: string[][],
): ImportInfo[] {
  const out: ImportInfo[] = [];
  imports.forEach((imp, i) => {
    if (!imp.literal) return;
    const names = [...new Set([...imp.names.filter(n => n !== '*'), ...(locals[i] ?? [])])];
    out.push({ spec: imp.specifier, names, line: imp.line });
  });
  return out;
}

export function extractImports(file: SourceFile): ImportInfo[] {
  const a = analyzeFile(asInput(file));
  return importsFromFacts(a.facts.imports, a.localNames);
}

/**
 * Resolves one import against a set of known paths (no tsconfig knowledge): relative paths, '@/' and '~/' (root or src/),
 * Python relative levels and the root/src/app layouts. Full config-aware resolution is done by analysis/resolve.ts.
 */
export function resolveImport(from: string, spec: string, language: string, known: Set<string>): string | null {
  return resolveImportLegacy(from, spec, language, known);
}

/** Top-level package name of a bare import, or null for relative imports. */
export function packageOf(spec: string, language: string): string | null {
  if (spec.startsWith('.') || spec.startsWith('@/') || spec.startsWith('~/')) return null;
  if (language === 'Python') return spec.split('.')[0] || null;
  const parts = spec.replace(/^node:/, '').split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

const LLM_PKGS = new Set([
  'openai',
  '@anthropic-ai/sdk',
  'anthropic',
  '@google/genai',
  '@google/generative-ai',
  'google',
  'ai',
  '@ai-sdk/openai',
  '@ai-sdk/anthropic',
  '@ai-sdk/google',
  'langchain',
  '@langchain/openai',
  '@langchain/anthropic',
  '@langchain/core',
  'langchain_openai',
  'langchain_anthropic',
  'litellm',
  'cohere',
  'mistralai',
  'groq',
]);
const DB_PKGS = new Set([
  'pg',
  'postgres',
  'mysql',
  'mysql2',
  'sqlite3',
  'better-sqlite3',
  'mongoose',
  'mongodb',
  'prisma',
  '@prisma/client',
  'drizzle-orm',
  'typeorm',
  'sequelize',
  'knex',
  'redis',
  'ioredis',
  'sqlalchemy',
  'psycopg',
  'psycopg2',
  'pymongo',
  'asyncpg',
  'bullmq',
  '@supabase/supabase-js',
  'supabase',
  'django',
]);
const NET_PKGS = new Set([
  'axios',
  'node-fetch',
  'got',
  'undici',
  'requests',
  'httpx',
  'aiohttp',
  'stripe',
  'nodemailer',
  '@sendgrid/mail',
]);
const FS_PKGS = new Set(['fs', 'fs/promises', 'node:fs', 'node:fs/promises', 'pathlib', 'shutil']);

export function sideEffectsOf(file: SourceFile, pkgs: string[]): SideEffect[] {
  const fx = new Set<SideEffect>();
  for (const p of pkgs) {
    if (LLM_PKGS.has(p)) fx.add('llm');
    if (DB_PKGS.has(p)) fx.add('database');
    if (NET_PKGS.has(p)) fx.add('network');
    if (FS_PKGS.has(p)) fx.add('filesystem');
  }
  if (/\bfetch\s*\(/.test(file.text)) fx.add('network');
  if (
    /\b(OPENROUTER|OPENAI|ANTHROPIC|GROQ|GEMINI|GOOGLE_GENERATIVE_AI|MISTRAL|DEEPSEEK|TOGETHER|XAI)_API_KEY\b|openrouter\.ai\/api/.test(
      file.text,
    )
  )
    fx.add('llm');
  if (file.language === 'Python' && /\bopen\s*\([^)]*['"][wa]/.test(file.text)) fx.add('filesystem');
  if (/\b(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b/.test(file.text)) fx.add('database');
  return [...fx];
}

export function layerOf(file: SourceFile, fx: SideEffect[], hasAiCalls: boolean): Layer {
  const p = file.path.toLowerCase();
  if (hasAiCalls) return 'ai';
  if (/(^|\/)(config|settings|constants?|env)(\.|\/)/.test(p)) return 'config';
  if (
    /(^|\/)(db|database|models?|repositor(y|ies)|schema|schemas|migrations?|prisma|stores?|cache|queues?|dao|entities|persistence)(\/|\.)/.test(
      p,
    )
  )
    return 'data';
  if (
    /(^|\/)(app|pages|routes?|routers?|api|components|views|controllers?|handlers?|ui|screens|cli|endpoints|web)(\/|\.)/.test(p) ||
    /\.(tsx|jsx)$/.test(p)
  )
    return 'interface';
  if (file.language === 'Python' && /@(app|router|bp|blueprint)\.(get|post|put|patch|delete|route)\(/.test(file.text)) return 'interface';
  return 'service';
}

export interface Structure {
  nodes: GraphNode[];
  edges: GraphEdge[];
  imports: Map<string, ImportInfo[]>;
  functions: Map<string, FunctionInfo[]>;
  packages: Map<string, string[]>;
}

const CERTAINTY_RANK: Record<Certainty, number> = { resolved: 0, heuristic: 1, unresolved: 2 };

/**
 * Builds file nodes and import edges. Layers and summaries are filled in later stages.
 * `configFiles` (tsconfig.json, package.json, pnpm-workspace.yaml, ...) are optional: with them the resolver understands
 * `paths`, `baseUrl` and workspaces; without them only relative imports and '@/' are resolved.
 */
export function buildStructure(files: SourceFile[], configFiles: { path: string; text: string }[] = []): Structure {
  const code = files.filter(f => !f.isTest);
  const isTest = new Map(files.map(f => [f.path, f.isTest]));
  const { result, localNames } = analyzeRepository(files.map(asInput), { configFiles });
  const factsByPath = new Map(result.files.map(f => [f.path, f]));
  const inCycle = new Set(result.metrics.cycles.flat());
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const imports = new Map<string, ImportInfo[]>();
  const functions = new Map<string, FunctionInfo[]>();
  const packages = new Map<string, string[]>();
  for (const f of files) {
    const facts = factsByPath.get(f.path);
    if (!facts) continue;
    imports.set(f.path, importsFromFacts(facts.imports, localNames.get(f.path) ?? []));
    functions.set(f.path, functionsFromFacts(facts.symbols));
    packages.set(f.path, []);
  }
  const pkgSets = new Map<string, Set<string>>();
  const edgeByKey = new Map<string, GraphEdge>();
  for (const e of result.edges) {
    if (e.external !== null) {
      let s = pkgSets.get(e.from);
      if (!s) pkgSets.set(e.from, (s = new Set()));
      s.add(e.external);
    }
    if (e.to === null || e.to === e.from || isTest.get(e.from) || isTest.get(e.to) !== false) continue;
    const key = `${e.from}>${e.to}`;
    const prev = edgeByKey.get(key);
    if (!prev) {
      const edge: GraphEdge = {
        from: e.from,
        to: e.to,
        type: 'imports',
        certainty: e.certainty,
        kind: e.kind,
        typeOnly: e.typeOnly,
        line: e.line,
      };
      edgeByKey.set(key, edge);
      edges.push(edge);
    } else {
      // Several imports between the same two files: the strongest evidence wins; type-only only if all are.
      if (CERTAINTY_RANK[e.certainty] < CERTAINTY_RANK[prev.certainty ?? 'resolved']) prev.certainty = e.certainty;
      prev.typeOnly = (prev.typeOnly ?? false) && e.typeOnly;
    }
  }
  for (const [p, s] of pkgSets) packages.set(p, [...s]);
  for (const f of code) {
    const facts = factsByPath.get(f.path);
    if (!facts) continue;
    const fx = sideEffectsOf(f, packages.get(f.path) ?? []);
    nodes.push({
      id: f.path,
      name: path.posix.basename(f.path),
      file: f.path,
      language: f.language,
      layer: 'service',
      loc: f.text.split('\n').length,
      functions: functions.get(f.path) ?? [],
      sideEffects: fx,
      summary: '',
      plain: '',
      summarySource: 'structure',
      hash: createHash('sha1').update(f.text).digest('hex').slice(0, 16),
      parser: facts.parser,
      inCycle: inCycle.has(f.path),
    });
  }
  return { nodes, edges, imports, functions, packages };
}
