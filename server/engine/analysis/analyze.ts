// Orchestration: language dispatch per file, resolver construction and graph building.
import type { CodeAnalysisResult, FileFacts } from '../../contracts/analysis';
import { buildGraphResult } from './graph';
import { countLines, isConfigFile, languageOf, looksBinary } from './languages';
import { parsePythonHeuristic } from './pyHeuristic';
import { initPythonParser, parsePythonTreeSitter, pythonParserReady } from './pyTreeSitter';
import { createResolver } from './resolve';
import { parseTypeScript } from './tsParser';
import type { AnalysisInput, AnalyzeOptions, AnalyzedFile } from './types';
import { DEFAULT_MAX_CALLS, DEFAULT_MAX_FILE_CHARS } from './types';

/**
 * Initialises the WASM runtime for Python parsing once (lazy singleton, safe to call repeatedly, never throws).
 * Resolves to true when tree-sitter is available. Until it has run, Python files use the heuristic parser.
 */
export async function initCodeAnalysis(): Promise<boolean> {
  return initPythonParser();
}

export function isTreeSitterReady(): boolean {
  return pythonParserReady();
}

function skippedFacts(path: string, text: string, skipped: NonNullable<FileFacts['skipped']>): AnalyzedFile {
  const language = languageOf(path);
  return {
    facts: {
      path,
      language,
      parser: 'none',
      loc: skipped === 'binary' ? 0 : countLines(text),
      imports: [],
      exports: [],
      symbols: [],
      calls: [],
      parseErrors: 0,
      skipped,
    },
    localNames: [],
  };
}

/** Analyses a single file. Never throws: failures yield `skipped: 'parse-failed'`. */
export function analyzeFile(input: AnalysisInput, options: AnalyzeOptions = {}): AnalyzedFile {
  const maxChars = options.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  const maxCalls = options.maxCallsPerFile ?? DEFAULT_MAX_CALLS;
  const { path, text } = input;
  const language = languageOf(path);
  if (language === 'unsupported') return skippedFacts(path, text, 'unsupported-language');
  if (text.length > maxChars) return skippedFacts(path, text, 'too-large');
  if (looksBinary(text)) return skippedFacts(path, text, 'binary');
  try {
    if (language === 'python') return parsePythonTreeSitter(path, text, maxCalls) ?? parsePythonHeuristic(path, text, maxCalls);
    return parseTypeScript(path, text, language, maxCalls);
  } catch (err) {
    console.warn(`[analysis] failed to analyse ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return skippedFacts(path, text, 'parse-failed');
  }
}

export interface RepositoryAnalysis {
  result: CodeAnalysisResult;
  /** Local binding names per import, parallel to each file's `imports` (compatibility layer). */
  localNames: Map<string, string[][]>;
}

/** Analyses a whole repository snapshot. Config files in `inputs` (tsconfig, package.json, ...) feed the resolver and are not code files. */
export function analyzeRepository(inputs: readonly AnalysisInput[], options: AnalyzeOptions = {}): RepositoryAnalysis {
  const configs = new Map<string, string>();
  for (const c of options.configFiles ?? []) configs.set(c.path, c.text);
  const files: FileFacts[] = [];
  const localNames = new Map<string, string[][]>();
  const seen = new Set<string>();
  for (const input of inputs) {
    if (seen.has(input.path)) continue;
    seen.add(input.path);
    if (isConfigFile(input.path)) {
      configs.set(input.path, input.text);
      continue;
    }
    const a = analyzeFile(input, options);
    files.push(a.facts);
    localNames.set(input.path, a.localNames);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const resolver = createResolver({ files: files.filter(f => !f.skipped).map(f => f.path), configs });
  return { result: buildGraphResult(files, resolver), localNames };
}

export function analyzeFiles(inputs: readonly AnalysisInput[], options: AnalyzeOptions = {}): CodeAnalysisResult {
  return analyzeRepository(inputs, options).result;
}
