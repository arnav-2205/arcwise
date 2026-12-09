/**
 * Types of the persistence API. Local to server/db on purpose: they describe what is STORED. The pipeline maps the
 * analysis contracts (server/contracts/analysis.ts) and legacy lib/types.ts shapes onto these inputs.
 */

export type RepoSource = 'github' | 'sample';
export type AnalysisStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type FeedbackState = 'accepted' | 'false_positive' | 'fixed';
export type ProviderName = 'openai' | 'anthropic';

export interface RepositoryRef {
  source: RepoSource;
  owner: string;
  name: string;
}

export interface RepositoryRecord extends RepositoryRef {
  id: string;
  userId: string;
}

/** Summary row used by lists and by ownership-checked lookups. */
export interface AnalysisRecord {
  id: string;
  userId: string;
  repositoryId: string;
  repository: RepositoryRef;
  branch: string;
  commitSha: string | null;
  status: AnalysisStatus;
  attempts: number;
  seq: number;
  stages: unknown[];
  cancelRequested: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  idempotencyKey: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

/** Full row including the stored result documents (no per-file / per-finding detail: those have their own readers). */
export interface AnalysisDetail extends AnalysisRecord {
  overview: unknown;
  graphMetrics: unknown;
  flows: unknown;
  warnings: unknown;
  llmUsage: unknown;
  pricingSnapshot: unknown;
  changes: unknown;
}

export interface CreateAnalysisInput {
  userId: string;
  repository: RepositoryRef;
  branch: string;
  commitSha?: string | null;
  /** Same (user, key) returns the existing analysis instead of creating a second one. */
  idempotencyKey?: string | null;
  stages?: unknown[];
  /** Test/import hook; defaults to now. Millisecond precision (the keyset cursor depends on it). */
  createdAt?: Date;
}

export interface ListAnalysesOptions {
  limit?: number;
  cursor?: string | null;
  status?: AnalysisStatus;
  repositoryId?: string;
}

export interface Page<T> {
  items: T[];
  /** Opaque; pass back as `cursor`. Null when there are no more rows. */
  nextCursor: string | null;
}

/* ---------- analysis results (input to saveAnalysisResults) ---------- */

export interface SymbolInput {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  async?: boolean;
  exported?: boolean;
  parent?: string | null;
}

export interface FileInput {
  path: string;
  language: string;
  parser: string;
  loc: number;
  contentHash?: string | null;
  layer?: string | null;
  summary?: string | null;
  plain?: string | null;
  summarySource?: string | null;
  sideEffects?: string[];
  inCycle?: boolean;
  isTest?: boolean;
  parseErrors?: number;
  skipped?: string | null;
  /** Already-redacted source. Stored gzip-compressed, only within the per-file and per-analysis caps. */
  content?: string | null;
  symbols?: SymbolInput[];
}

export interface EdgeInput {
  fromPath: string;
  toPath: string | null;
  specifier: string;
  kind: string;
  certainty: string;
  externalPackage?: string | null;
  typeOnly?: boolean;
  line?: number;
}

export interface FindingInput {
  filePath: string;
  ruleId: string;
  ruleSlug?: string | null;
  title: string;
  severity: string;
  confidence: string;
  kind?: 'confirmed' | 'potential';
  category: string;
  source?: 'rule' | 'llm';
  startLine: number;
  endLine: number;
  evidence?: string[];
  why?: string;
  remediation?: string | null;
  cwe?: string | null;
  fix?: unknown;
  note?: string | null;
  /** Stable per analysis (unique). Feedback is keyed by it, so it must survive re-analysis of the same code. */
  fingerprint: string;
}

export interface PromptInput {
  /** Caller-chosen key so call sites can reference the prompt before ids exist. */
  key: string;
  name: string;
  filePath: string;
  line?: number;
  /** Must be redacted by the caller. */
  textRedacted: string;
  tokens?: number;
  static?: boolean;
  source?: string;
}

export interface CallSiteInput {
  key: string;
  filePath: string;
  fn: string;
  startLine: number;
  endLine: number;
  provider: string;
  api: string;
  model: string;
  modelResolved: string;
  inLoop?: boolean;
  maxTokens?: number | null;
  streaming?: boolean;
  tools?: boolean;
  hasTimeout?: boolean;
  hasRetry?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  outputTokensSource: string;
  callsPerMonth?: number;
  callsSource: string;
  costBasis?: 'estimated' | 'measured';
  monthlyCostUsd?: number | null;
  flags?: string[];
  quality: string;
  promptKey?: string | null;
}

export interface RecommendationInput {
  callSiteKey: string;
  kind: string;
  title: string;
  detail?: string;
  savingLow?: number | null;
  savingHigh?: number | null;
  assumptions?: unknown;
  qualityRisk: string;
  confidence?: string | null;
  status?: 'estimated' | 'testing' | 'validated' | 'inconclusive' | 'failed';
  change?: unknown;
  candidate?: unknown;
  replayable?: boolean;
}

export interface AnalysisResultsInput {
  commitSha?: string | null;
  overview?: unknown;
  graphMetrics?: unknown;
  flows?: unknown;
  warnings?: unknown;
  llmUsage?: unknown;
  pricingSnapshot?: unknown;
  changes?: unknown;
  files: FileInput[];
  edges: EdgeInput[];
  findings: FindingInput[];
  prompts: PromptInput[];
  callSites: CallSiteInput[];
  recommendations: RecommendationInput[];
}

export interface SaveLimits {
  /** Source larger than this (UTF-8 bytes) is not stored. Default 256 KiB. */
  maxContentBytesPerFile: number;
  /** Total uncompressed source stored per analysis. Default 20 MiB. */
  maxContentBytesPerAnalysis: number;
}

export interface SaveStats {
  files: number;
  symbols: number;
  edges: number;
  findings: number;
  prompts: number;
  callSites: number;
  recommendations: number;
  contentStored: number;
  /** Files whose content was over a cap (still stored as rows, without source). */
  contentSkipped: number;
  /** key -> id, so the caller can link experiments and replays. */
  callSiteIds: Record<string, string>;
  /** Ids in input order. */
  recommendationIds: string[];
}
