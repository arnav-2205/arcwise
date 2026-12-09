// Local types of the analysis module. The public result shapes live in server/contracts/analysis.ts (lead-owned).
import type { FileFacts } from '../../contracts/analysis';

/** One file handed to the analyzer. */
export interface AnalysisInput {
  /** Repo-relative path with forward slashes. */
  path: string;
  text: string;
}

export interface AnalyzeOptions {
  /** Files larger than this many characters are skipped with `too-large`. Default 1 MiB. */
  maxFileChars?: number;
  /** Maximum call facts recorded per file. Default 2000. */
  maxCallsPerFile?: number;
  /** Extra config files (tsconfig, package.json, pnpm-workspace.yaml) that are not part of the code files. */
  configFiles?: AnalysisInput[];
}

/** Result of analysing one file. `localNames[i]` are the local binding names introduced by `facts.imports[i]`. */
export interface AnalyzedFile {
  facts: FileFacts;
  localNames: string[][];
}

export const DEFAULT_MAX_FILE_CHARS = 1_048_576;
export const DEFAULT_MAX_CALLS = 2000;
