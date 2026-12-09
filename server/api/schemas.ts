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
