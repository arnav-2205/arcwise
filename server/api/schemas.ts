/**
 * API v1 request schemas. One definition drives three things: runtime validation (server/http/validate.ts),
 * TypeScript types, and the generated OpenAPI document. Keep limits tight: every string and number is bounded.
 */
import { z } from 'zod';

export const FIXTURES = ['helpdesk', 'fastapi-support', 'nextjs-chat'] as const;

export const IdParam = z.object({ id: z.string().uuid() });
export const AnalysisChildParams = z.object({ id: z.string().uuid(), childId: z.string().min(1).max(200) });

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** Opaque keyset cursor returned as `nextCursor` by the previous page. */
  cursor: z.string().max(300).optional(),
});

export const ListAnalysesQuery = PageQuery.extend({
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']).optional(),
  repo: z.string().max(200).optional(),
});

export const CreateAnalysisBody = z
  .object({
    repoUrl: z.string().trim().max(300).optional(),
    branch: z.string().trim().max(200).optional(),
    fixture: z.enum(FIXTURES).optional(),
    /** Explicit consent to send (redacted) repository content to the configured LLM provider. Defaults to off. */
    consentSendToLlm: z.boolean().default(false),
  })
  .refine(b => Boolean(b.repoUrl) !== Boolean(b.fixture), { message: 'Provide either repoUrl or fixture, not both.' });

export const BranchesQuery = z.object({ url: z.string().trim().max(300) });

export const GraphQuery = z.object({
  maxNodes: z.coerce.number().int().min(20).max(1000).default(300),
  focus: z.string().max(500).optional(),
  expand: z.string().max(500).optional(),
  q: z.string().trim().max(100).optional(),
  includeExternal: z
    .enum(['0', '1', 'true', 'false'])
    .optional()
    .transform(v => v === '1' || v === 'true'),
});

export const FilesQuery = PageQuery.extend({
  q: z.string().trim().max(100).optional(),
  layer: z.enum(['interface', 'service', 'ai', 'data', 'config']).optional(),
  inCycle: z.enum(['0', '1', 'true', 'false']).optional(),
});

export const FindingsQuery = PageQuery.extend({
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  kind: z.enum(['confirmed', 'potential']).optional(),
  source: z.enum(['rule', 'llm']).optional(),
  q: z.string().trim().max(100).optional(),
  includeDismissed: z.enum(['0', '1', 'true', 'false']).optional(),
});

export const FindingFeedbackBody = z.object({ status: z.enum(['accepted', 'false_positive', 'fixed']).nullable() });

export const CallSiteVolumeBody = z.object({ callsPerMonth: z.number().int().min(0).max(10_000_000_000) });

export const UsageImportBody = z.object({ name: z.string().trim().min(1).max(120), text: z.string().min(1).max(20_000_000) });

export const SettingsBody = z.object({
  currency: z.enum(['INR', 'USD']).optional(),
  fxRate: z.number().positive().max(100_000).optional(),
  fxAsOf: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  defaultDelta: z.number().positive().max(50).optional(),
});

export const ProviderParam = z.object({ provider: z.enum(['openai', 'anthropic']) });
export const ProviderKeyBody = z.object({ key: z.string().trim().min(8).max(400).nullable() });

export const OptimiseBody = z.object({ siteId: z.string().min(1).max(400) });

export const Assertion = z.object({
  type: z.enum(['contains', 'regex', 'json-path-equals', 'max-length']),
  value: z.string().max(2000),
  path: z.string().max(200).optional(),
});

/** Shared by the cost-estimate and the start-evaluation calls. `delta` is the non-inferiority margin in score points. */
export const EvaluationConfig = z.object({
  inputs: z.string().max(5_000_000).optional(),
  synthetic: z.boolean().default(false),
  delta: z.number().positive().max(50).optional(),
  alpha: z.number().gt(0).lt(0.5).default(0.025),
  repeats: z.number().int().min(1).max(5).default(1),
  temperature: z.number().min(0).max(1).default(0),
  seed: z.number().int().min(0).max(2_147_483_647).default(42),
  assertions: z.array(Assertion).max(20).optional(),
});
export const EvaluationEstimateBody = EvaluationConfig.pick({ synthetic: true }).extend({
  n: z.number().int().min(1).max(1000).optional(),
});
/** `confirmedCostUsd` must equal the estimate the user was shown; the server rejects a mismatch. */
export const EvaluationStartBody = EvaluationConfig.extend({
  confirmedCostUsd: z.number().min(0),
  key: z.string().trim().min(8).max(400).optional(),
});

export type CreateAnalysisInput = z.infer<typeof CreateAnalysisBody>;
export type EvaluationStartInput = z.infer<typeof EvaluationStartBody>;

/* ==================================================================================================================
 * Route-local request schemas, mirrored here so the OpenAPI document can reference them. server/routes/api.ts and
 * server/authn/router.ts still declare their own copies (same definitions); tests/api/openapi.test.ts checks that the
 * live routes enforce these limits. Follow-up: import these in the routes and delete the local copies.
 * ================================================================================================================== */

export const ListAnalysesPageQuery = ListAnalysesQuery.extend({
  limit: z.coerce.number().int().min(1).max(100).optional().describe('Page size. Default 100 on /api, 25 on /api/v1.'),
});
export const SourceQuery = z.object({
  path: z
    .string()
    .min(1)
    .max(1000)
    .refine(p => ![...p].some(c => c.charCodeAt(0) < 32), { message: 'The path contains control characters.' })
    .describe('Repository-relative file path.'),
});
export const FindingParams = z.object({ id: z.string().uuid(), fid: z.string().min(1).max(200).describe('Finding fingerprint.') });
export const RecommendationParams = z.object({ id: z.string().uuid(), rid: z.string().uuid() });
export const ReportParams = z.object({ vid: z.string().max(64).describe('Validation report (experiment) id.') });
export const CallSiteVolumeEditBody = CallSiteVolumeBody.extend({ siteId: z.string().min(1).max(400) });
export const AnalysisProviderKeyBody = z.object({
  provider: z.enum(['openai', 'anthropic']),
  key: z.string().trim().min(8).max(400).nullable().describe('The API key to store (sealed at rest), or null to delete it.'),
});
export const ReplayEstimateBody = EvaluationEstimateBody.extend({ n: z.number().int().min(1).max(1000).optional() });
export const SignupBody = z.object({
  email: z.string().max(320),
  password: z.string().max(1024),
  name: z.string().max(200).optional(),
  next: z.unknown().optional().describe('Same-site path to go to afterwards; anything else becomes "/".'),
});
export const LoginBody = z.object({
  email: z.string().max(320),
  password: z.string().max(1024),
  next: z.unknown().optional().describe('Same-site path to go to afterwards; anything else becomes "/".'),
});

/* ==================================================================================================================
 * Response schemas (documentation only: responses are not validated at runtime). Each mirrors what the handler sends.
 * ================================================================================================================== */

const isoTime = z.string().describe('ISO 8601 timestamp.');
const JobStatusEnum = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']);
const LegacyStatusEnum = z
  .enum(['queued', 'running', 'done', 'failed'])
  .describe('Legacy status: completed is reported as done, cancelled as failed.');

export const ErrorResponse = z
  .object({
    error: z.object({
      code: z.enum([
        'VALIDATION_FAILED',
        'UNAUTHENTICATED',
        'FORBIDDEN',
        'NOT_FOUND',
        'CONFLICT',
        'RATE_LIMITED',
        'PAYLOAD_TOO_LARGE',
        'UNPROCESSABLE',
        'UPSTREAM_FAILED',
        'INTERNAL',
      ]),
      message: z.string().describe('Human-readable; safe to show. Internal details are never returned.'),
      requestId: z.string().optional().describe('Echo of the X-Request-Id response header.'),
      details: z
        .unknown()
        .optional()
        .describe('VALIDATION_FAILED from zod: [{ path, message }]. RATE_LIMITED: { retryAfterSec } (absent on the SSE cap).'),
    }),
  })
  .describe('The single error shape of the API (server/http/errors.ts).');

export const HealthResponse = z.object({ status: z.literal('ok'), uptimeSec: z.number().int() });
export const ReadyResponse = z.object({
  status: z.enum(['ready', 'not-ready']),
  checks: z.record(z.string()).describe('database: ok | error: ...; redis: ok | ok (warning: CODE) | unreachable | not-configured.'),
});

export const PublicUser = z.object({
  id: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});
export const AuthSuccessResponse = z.object({
  ok: z.literal(true),
  next: z.string().describe('Sanitised same-site path.'),
  user: PublicUser,
});
export const OkResponse = z.object({ ok: z.literal(true) });

export const LegacyUser = z.object({
  id: z.string(),
  login: z.string().describe('name, else the local part of the email, else "user".'),
  name: z.string().nullable(),
  email: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});
export const MeResponse = z.object({
  user: LegacyUser.nullable().describe('null when not signed in.'),
  auth: z.object({
    github: z.boolean().describe('GitHub OAuth is configured.'),
    dev: z.boolean().describe('Guest access (ARCWISE_GUEST) is on.'),
  }),
});

export const SettingsResponse = z.object({
  currency: z.enum(['INR', 'USD']),
  fxRate: z.number().describe('INR per USD.'),
  fxAsOf: z.string(),
  defaultDelta: z.number().describe('Default non-inferiority margin (score points).'),
});

export const PricingStatusResponse = z.object({
  asOf: z.string(),
  verifiedCount: z.number().int(),
  unverifiedCount: z.number().int(),
  unverifiedIds: z.array(z.string()),
  staleIds: z.array(z.string()),
});

export const ConfigResponse = z.object({
  llm: z.boolean().describe('The server has a model configured.'),
  llmConsentRequired: z.literal(true),
  canStoreKeys: z.boolean().describe('ARCWISE_ENCRYPTION_KEY is set, so provider keys can be stored.'),
  settings: SettingsResponse.describe("The caller's settings, or the defaults when signed out."),
  fixtures: z.array(z.string()).describe('Sample projects present on this server.'),
  pricingAsOf: z.string(),
  stalePrices: z.number().int().describe('Number of price entries older than 30 days.'),
  pricing: PricingStatusResponse,
  github: z.boolean(),
});

export const ModelPriceResponse = z
  .object({
    provider: z.string(),
    input: z.number(),
    output: z.number(),
    cachedInput: z.number(),
    cacheWrite: z.number(),
    batchInput: z.number(),
    batchOutput: z.number(),
    cheaper: z.string().optional(),
    source: z.string(),
    checked: z.string(),
    verification: z.string(),
    currency: z.literal('USD'),
  })
  .describe('USD per 1M tokens.');

export const PricingResponse = z.object({
  currency: z.literal('USD'),
  unit: z.literal('per 1M tokens'),
  asOf: z.string(),
  generatedAt: isoTime,
  summary: z.object({ total: z.number().int(), verified: z.number().int(), unverified: z.number().int(), stale: z.number().int() }),
  warning: z.string().nullable(),
  models: z.record(ModelPriceResponse).describe('Keyed by canonical model id.'),
  example: z.number().describe('monthlyCost(gpt-4o, 1000 calls, 1000 in, 100 out) in USD.'),
});

export const RepoResponse = z.object({
  fullName: z.string(),
  description: z.string().nullable(),
  language: z.string().nullable(),
  updatedAt: z.string(),
  defaultBranch: z.string(),
  private: z.boolean().describe('Always false: private repositories are filtered out.'),
});
export const BranchesResponse = z.object({ branches: z.array(z.string()), defaultBranch: z.string().nullable() });

export const AnalysisSummaryResponse = z.object({
  id: z.string().uuid(),
  repo: z.string(),
  branch: z.string(),
  commit: z.string().describe('Empty until the source is fetched.'),
  status: LegacyStatusEnum,
  createdAt: isoTime,
});
export const AnalysisListItemV1 = AnalysisSummaryResponse.extend({
  status: JobStatusEnum.describe('Raw job status (not the legacy mapping).'),
  attempts: z.number().int(),
});
export const AnalysisPageV1 = z.object({
  items: z.array(AnalysisListItemV1),
  nextCursor: z.string().nullable().describe('Pass back as `cursor`; null on the last page.'),
});
export const CreateAnalysisResponse = z.object({
  id: z.string().uuid(),
  created: z.boolean().describe('false when an earlier request with the same Idempotency-Key already created it.'),
});
export const CancelAnalysisResponse = z.object({ id: z.string().uuid(), status: JobStatusEnum, cancelRequested: z.boolean() });
export const DeleteAnalysisResponse = z.object({ deleted: z.string().uuid() });
export const SourceTextResponse = z.object({ text: z.string().describe('Redacted source as stored.') });

const StageResponse = z.object({
  key: z.enum(['clone', 'parse', 'map', 'explain', 'risk', 'cost', 'assemble']),
  label: z.string(),
  status: z.enum(['pending', 'running', 'done', 'failed', 'skipped']),
  count: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});
const looseItem = (what: string) => z.object({}).passthrough().describe(what);

/** The legacy document (lib/types.ts `Analysis`). Top-level fields are exact; nested items are described, not enumerated. */
export const AnalysisDocument = z
  .object({
    id: z.string().uuid(),
    ownerId: z.string(),
    repo: z.string(),
    branch: z.string(),
    commit: z.string(),
    status: LegacyStatusEnum,
    createdAt: isoTime,
    source: z.enum(['github', 'fixture']),
    error: z.string().optional().describe('Present only when failed or cancelled.'),
    stages: z.array(StageResponse),
    overview: z
      .object({
        description: z.string(),
        languages: z.array(z.object({ name: z.string(), files: z.number().int() })),
        frameworks: z.array(z.string()),
        fileCount: z.number().int(),
        loc: z.number().int(),
      })
      .nullable(),
    graph: z
      .object({
        nodes: z.array(looseItem('GraphNode: id, name, file, language, layer, loc, functions, sideEffects, summary, plain, ...')),
        edges: z.array(looseItem('GraphEdge: from, to, type, certainty?, kind?, typeOnly?, line?')),
        flows: z.array(looseItem('Flow: name, description, steps')),
      })
      .nullable(),
    findings: z.array(looseItem('Finding: id, rule, ruleId?, title, severity, confidence, kind?, category, source, file, lines, ...')),
    feedback: z.record(z.enum(['accepted', 'false_positive', 'fixed'])).describe('Triage by finding fingerprint.'),
    callSites: z.array(looseItem('CallSite: id (path#fn), file, fn, provider, model, tokens, callsPerMonth, monthlyCostUsd?, ...')),
    prompts: z.array(looseItem('Prompt: id, name, file, line, text, tokens, usedBy')).optional(),
    recommendations: z.array(looseItem('Recommendation: id, siteId, kind, title, detail, saving, qualityRisk, status, change, ...')),
    validations: z.array(looseItem('ValidationReport (see ReportResponse.report)')),
    ledger: z.array(looseItem('LedgerEntry: id, recId, siteId, title, monthlySaving, validationId, createdAt')),
    usageImports: z.array(z.object({ name: z.string(), format: z.string(), rows: z.number().int(), importedAt: isoTime })),
    pricingAsOf: z.string(),
    llm: z.object({
      used: z.boolean(),
      estimatedTokens: z.number(),
      inputTokens: z.number(),
      outputTokens: z.number(),
      costUsd: z.number().nullable(),
    }),
    changes: z
      .object({ since: z.string(), added: z.array(z.string()), removed: z.array(z.string()), modified: z.array(z.string()) })
      .nullable(),
    warnings: z.array(z.string()),
  })
  .describe('The whole legacy analysis document (lib/types.ts Analysis). Can be large; prefer the paged readers.');

export const FileRecordResponse = z.object({
  id: z.string(),
  path: z.string(),
  language: z.string(),
  parser: z.string(),
  loc: z.number().int(),
  contentHash: z.string().nullable(),
  layer: z.string().nullable(),
  summary: z.string().nullable(),
  plain: z.string().nullable(),
  summarySource: z.string().nullable(),
  sideEffects: z.array(z.string()),
  inCycle: z.boolean(),
  isTest: z.boolean(),
  parseErrors: z.number().int(),
  skipped: z.string().nullable(),
});
export const FilesPageResponse = z.object({ items: z.array(FileRecordResponse), nextCursor: z.string().nullable() });
export const EdgeRecordResponse = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string().nullable(),
  specifier: z.string(),
  kind: z.string(),
  certainty: z.string(),
  externalPackage: z.string().nullable(),
  typeOnly: z.boolean(),
  line: z.number().int(),
});
export const EdgesPageResponse = z.object({ items: z.array(EdgeRecordResponse), nextCursor: z.string().nullable() });
export const GraphSummaryResponse = z.object({
  fileCount: z.number().int(),
  loc: z.number().int(),
  filesInCycles: z.number().int(),
  byLayer: z.array(z.object({ layer: z.string(), files: z.number().int() })),
  byLanguage: z.array(z.object({ language: z.string(), files: z.number().int() })),
  edges: z.object({
    total: z.number().int(),
    internal: z.number().int(),
    external: z.number().int(),
    byCertainty: z.array(z.object({ certainty: z.string(), count: z.number().int() })),
  }),
  topExternalPackages: z.array(z.object({ name: z.string(), imports: z.number().int() })),
  topFanIn: z.array(z.object({ path: z.string(), count: z.number().int() })),
  topFanOut: z.array(z.object({ path: z.string(), count: z.number().int() })),
});

export const FindingFeedbackResponse = z.object({
  feedback: z.record(z.enum(['accepted', 'false_positive', 'fixed'])).describe("This analysis's findings only, by fingerprint."),
});
export const UsageImportResponse = z.object({
  analysis: AnalysisDocument,
  matched: z.array(z.string()).describe('Model names from the file that matched a call site.'),
  unmatched: z.array(z.string()),
});
export const OptimiseResponse = z.object({
  result: z.object({
    original: z.string(),
    rewrite: z.string(),
    before: z.number().int().describe('Tokens before.'),
    after: z.number().int().describe('Tokens after.'),
    method: z.enum(['llm', 'rules']),
    warning: z.string().optional(),
    checklist: z.array(z.object({ instruction: z.string(), kept: z.boolean(), where: z.string().nullable() })),
  }),
  analysis: AnalysisDocument.describe('Re-assembled document (unchanged when the rewrite saved nothing).'),
  llm: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }),
  warning: z.string().optional(),
});
export const KeyStatusResponse = z.object({
  openai: z.boolean().describe('A key is stored.'),
  anthropic: z.boolean(),
  canStore: z.boolean(),
});
export const ReplayEstimateResponse = z.object({
  n: z.number().int(),
  costUsd: z.number(),
  provider: z.enum(['openai', 'anthropic']).nullable(),
  replayable: z.boolean(),
});
export const ReplayStartedResponse = z.object({ started: z.literal(true), experimentId: z.string().uuid() });
export const ReportResponse = z.object({
  report: z
    .object({
      id: z.string(),
      recId: z.string(),
      siteId: z.string(),
      createdAt: z.string(),
      inputsSource: z.enum(['uploaded', 'synthetic']),
      n: z.number().int(),
      meanDiff: z.number(),
      ci: z.tuple([z.number(), z.number()]),
      delta: z.number(),
      passed: z.boolean(),
      decision: z.enum(['validated', 'inconclusive', 'failed']).optional(),
      reason: z.string().optional(),
      monthlySaving: z.number(),
    })
    .passthrough()
    .describe('lib/types.ts ValidationReport (also: scoring, baseline, candidate, examples, errors, assumedMonthlyCalls, volumeSource).'),
  repo: z.string().nullable(),
  title: z.string(),
  usesShorterPrompt: z.boolean(),
  callsPerMonth: z.number().nullable(),
  pricingAsOf: z.string().nullable(),
});
