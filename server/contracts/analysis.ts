/**
 * CONTRACT: static-analysis output. Produced by server/engine/analysis (parsing, resolution, graph),
 * persisted by server/db, rendered by the frontend. Lead-owned: request changes, do not edit.
 *
 * Honesty rule: every relationship says HOW sure we are. We never present a heuristic as resolved.
 */

/** resolved   = deterministically mapped (relative path exists, tsconfig/workspace alias matched, package name read from the import).
 *  heuristic  = plausible but not guaranteed (python absolute import guessed from the repo layout, member call on an unknown object).
 *  unresolved = looks internal but no target file was found. */
export type Certainty = 'resolved' | 'heuristic' | 'unresolved';

export type SourceLanguage = 'typescript' | 'javascript' | 'python' | 'unsupported';
export type ParserKind = 'typescript-ast' | 'tree-sitter' | 'heuristic' | 'none';
export type ImportKind = 'import' | 'export-from' | 'dynamic-import' | 'require' | 'python-import' | 'python-from';

export interface ImportFact {
  /** The specifier exactly as written: "./a", "@/lib/x", "react", ".util", "os.path". */
  specifier: string;
  /** Imported binding names (empty for side-effect imports, ["*"] for namespace/star). */
  names: string[];
  kind: ImportKind;
  /** TypeScript `import type` / `export type`. Type-only imports do not exist at runtime. */
  typeOnly: boolean;
  line: number;
  /** false when the specifier is not a string literal (e.g. import(variable)); such imports cannot be resolved. */
  literal: boolean;
}

export interface ExportFact {
  name: string;
  kind: 'function' | 'class' | 'variable' | 'type' | 'default' | 're-export';
  line: number;
}

export interface SymbolFact {
  name: string;
  kind: 'function' | 'class' | 'method';
  startLine: number;
  endLine: number;
  async: boolean;
  exported: boolean;
  /** Enclosing class for methods. */
  parent?: string;
}

export interface CallFact {
  /** "foo", "service.create", "pkg.fn". */
  callee: string;
  line: number;
  /** resolved only when the callee is an imported binding or a local symbol; otherwise heuristic. Never claim a full call graph. */
  certainty: Certainty;
}

export interface FileFacts {
  path: string;
  language: SourceLanguage;
  parser: ParserKind;
  loc: number;
  imports: ImportFact[];
  exports: ExportFact[];
  symbols: SymbolFact[];
  calls: CallFact[];
  /** Syntax errors found (the file is still analysed best-effort). */
  parseErrors: number;
  /** Set when the file was not (fully) analysed. */
  skipped?: 'too-large' | 'binary' | 'unsupported-language' | 'parse-failed';
}

export interface DependencyEdge {
  from: string;
  /** Target file path inside the repository, or null for external/unresolved. */
  to: string | null;
  specifier: string;
  kind: ImportKind;
  certainty: Certainty;
  /** npm/PyPI package name when the import is external (certainty is 'resolved' for the package identity). */
  external: string | null;
  typeOnly: boolean;
  line: number;
}

export interface GraphMetrics {
  fileCount: number;
  parsedFileCount: number;
  skippedFileCount: number;
  internalEdgeCount: number;
  externalPackageCount: number;
  unresolvedImportCount: number;
  heuristicEdgeCount: number;
  /** Strongly connected components with more than one file (or a self-import), as sorted path lists. */
  cycles: string[][];
  maxFanIn: { path: string; count: number } | null;
  maxFanOut: { path: string; count: number } | null;
  parserCounts: Record<ParserKind, number>;
}

export interface CodeAnalysisResult {
  files: FileFacts[];
  edges: DependencyEdge[];
  externalPackages: { name: string; usedBy: number }[];
  /** Detected monorepo workspace packages (name -> directory). */
  workspaces: { name: string; dir: string }[];
  metrics: GraphMetrics;
}
