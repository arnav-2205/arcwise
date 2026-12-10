// Types shared by the cost modules. Local on purpose: lib/types.ts is lead-owned.
import type { CallSite, Diff, PromptInfo, Recommendation } from '../../../lib/types';

export type ModelResolution = CallSite['modelResolved'];

/**
 * Booleans and short signatures derived from the call's source text while it is available.
 * The raw argument text is never stored (audit S-6); analyzers read these instead, so they can re-run later
 * (for example after a volume change) when the source is gone.
 */
export interface SiteFacts {
  /** The call already marks content as cacheable (cache_control, cachedContent, cacheControl). */
  cacheConfigured: boolean;
  /** The conversation history or a whole document is passed through (`...history`, `messages: thread`). */
  historyPassed: boolean;
  /** Prompt or arguments look like a classification / short-label task (used by model-fit). */
  classifyTask: boolean;
  /** The model's text is parsed with JSON.parse / json.loads in the enclosing function. */
  parsesJson: boolean;
  /** Structured output is already requested (response_format, responseSchema, generateObject, ...). */
  structuredOutputConfigured: boolean;
  /** The enclosing function branches on input difficulty or complexity (evidence for model-routing). */
  difficultySignal: boolean;
  /** Hash of the user-content expression, used to detect two sites sending the same input. */
  userContentSig: string | null;
  /** Where the system prompt text lives: file and 1-based line range of the defining expression. */
  promptOrigin: { file: string; lines: [number, number] } | null;
  /** Which detector produced the site. */
  detector: 'typescript-ast' | 'regex';
  /** Static system-prompt tokens and the user-content assumption that made up `inputTokens`. */
  inputBasis: { systemPromptTokens: number; userTokensAssumed: number; kind: 'chat' | 'embedding' };
  /** Heuristic used for output tokens when no usage data exists. */
  outputBasis: 'embedding' | 'classification-heuristic' | 'general-heuristic' | 'max-tokens-cap';
}

export interface DetectedSite extends CallSite {
  /** Always undefined in output: raw arguments are not persisted. Kept on the type for backward compatibility. */
  argsText?: undefined;
  facts: SiteFacts;
}

/** A call site as produced by either detector, before ids, token estimates and facts are assembled. */
export interface RawSite {
  provider: string;
  api: string;
  /** 1-based start line (callee) and end line of the call expression. */
  line: number;
  lines: [number, number];
  model: { value: string; how: ModelResolution };
  maxTokens: number | null;
  streaming: boolean;
  tools: boolean;
  hasTimeout: boolean;
  hasRetry: boolean;
  systemPrompt: PromptInfo | null;
  promptOrigin: { file: string; lines: [number, number] } | null;
  inLoop: boolean;
  fnName: string | null;
  /** Derived from the arguments before they are discarded. */
  args: {
    classifyOutput: boolean;
    classifyTask: boolean;
    cacheConfigured: boolean;
    historyPassed: boolean;
    structuredOutputConfigured: boolean;
    userContentSig: string | null;
  };
  scope: { parsesJson: boolean; difficultySignal: boolean; cacheConfigured: boolean };
  detector: 'typescript-ast' | 'regex';
}

/* ---------------- recommendations v2 ---------------- */

/** The kinds in lib/types.ts plus the two added by recommendations v2. */
export type CostRecKind = Recommendation['kind'] | 'model-routing' | 'structured-output';

export type Provenance = 'estimated' | 'measured';

export interface Assumption {
  label: string;
  value: string | number;
  /** assumed = a default or heuristic. from-code = read from the source. user = edited by the user. measured = from usage data. */
  basis: 'assumed' | 'from-code' | 'user' | 'measured';
}

export interface RecommendationExplanation {
  problem: string;
  proposal: string;
  /** USD per month. Always an estimate until an experiment validates the change. */
  savingRange: { low: number; high: number; unit: 'USD/month'; provenance: 'estimated' } | null;
  assumptions: Assumption[];
  qualityRisk: { level: 'low' | 'medium' | 'high'; reason: string };
  confidence: { level: 'high' | 'medium' | 'low'; reason: string };
  /** What must be replayed before the change may be called validated. */
  evaluationRequirement: string;
  /** Suggested change as a diff. Arcwise never edits source code itself. */
  suggestedDiff: Diff;
}

/** A recommendation from the cost analyzers. `status` is always 'unvalidated' when produced here. */
export interface CostRecommendation extends Omit<Recommendation, 'kind'> {
  kind: CostRecKind;
  explanation: RecommendationExplanation;
}
