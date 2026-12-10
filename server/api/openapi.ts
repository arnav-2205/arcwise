/**
 * The OpenAPI 3.1 document for the real HTTP API, generated from the same zod schemas the routes validate with
 * (server/api/schemas.ts). Served at GET /api/v1/openapi.json and /api/openapi.json; browsed at /api/docs.
 *
 * OPERATIONS below is the single list of documented routes. tests/api/openapi.test.ts walks the router stack of the real
 * Express app and fails when a mounted route is missing here (or a documented one is not mounted), and probes every
 * operation over HTTP to check its auth requirement. Each entry was written from the handler, not from intent.
 */
import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  type ResponseConfig,
  type RouteConfig,
} from '@asteasolutions/zod-to-openapi';
import { z, type AnyZodObject, type ZodTypeAny } from 'zod';
import * as S from './schemas';

// Adds `.openapi()` to the zod prototype (the registry needs it). Existing schema instances gain the method too.
extendZodWithOpenApi(z);

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Auth = 'session' | 'public' | 'metrics';
type Tag = 'Operations' | 'Docs' | 'Auth' | 'Account' | 'Analyses' | 'Analysis readers' | 'Cost edits' | 'Quality gate' | 'Reports';

/** Where each router is mounted (server/routes/index.ts). */
export const MOUNTS = {
  ops: ['', '/api/v1', '/api'],
  api: ['/api/v1', '/api'],
  docs: ['/api/v1', '/api'],
  auth: ['/auth'],
} as const;
type Router = keyof typeof MOUNTS;

interface Responses {
  [status: number]: ResponseConfig;
}

export interface Operation {
  router: Router;
  method: Method;
  /** Express-style path relative to the mount, e.g. /analyses/:id */
  path: string;
  tag: Tag;
  summary: string;
  description?: string;
  auth: Auth;
  params?: AnyZodObject;
  query?: AnyZodObject;
  body?: ZodTypeAny;
  bodyLimit?: string;
  headers?: AnyZodObject;
  /** Success (and other non-error) responses. Error statuses are listed in `errors`. */
  ok: Responses | ((mount: string) => Responses);
  /** Error statuses this route can really produce (besides the automatic ones: see errorStatuses()). */
  errors?: number[];
  /** Runs through validate() (400 VALIDATION_FAILED with zod details). */
  validated?: boolean;
  /** Mount-specific text, e.g. the /api vs /api/v1 shape differences. */
  describeMount?: (mount: string) => string | undefined;
}

/* ------------------------------------------------------------------ response helpers */

const json = (schema: ZodTypeAny, description: string, headers?: ResponseConfig['headers']): ResponseConfig => ({
  description,
  ...(headers ? { headers } : {}),
  content: { 'application/json': { schema } },
});
const text = (description: string, mediaType = 'text/plain'): ResponseConfig => ({
  description,
  content: { [mediaType]: { schema: { type: 'string' } } },
});
const redirect = (description: string): ResponseConfig => ({
  description,
  headers: { Location: { description: 'Redirect target.', schema: { type: 'string' } } },
});

const ERROR_TEXT: Record<number, string> = {
  400: 'VALIDATION_FAILED: the params, query or body failed validation (details: [{ path, message }]), or a handler rejected the input.',
  401: 'UNAUTHENTICATED: no valid session cookie.',
  403: 'FORBIDDEN: cross-site request refused. POST/PUT/PATCH/DELETE must be same-origin (Sec-Fetch-Site, Origin or Referer), and a header-less request carrying a session cookie is refused.',
  404: 'NOT_FOUND: does not exist, or belongs to another user (existence is never confirmed across users).',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE: the JSON body is over the limit.',
  422: 'UNPROCESSABLE',
  429: 'RATE_LIMITED: wait for Retry-After seconds.',
  500: 'INTERNAL: unexpected failure (logged with the request id; no internals are returned).',
  502: 'UPSTREAM_FAILED: GitHub or git failed.',
};

/* ------------------------------------------------------------------ the operations */

const ANALYSIS_404 = 'NOT_FOUND: the analysis does not exist or is not yours.';
const NOT_FINISHED_409 = 'CONFLICT: the analysis has not finished yet ("Wait until the analysis has finished.").';

const SSE_V1 = [
  'Server-sent events. `retry: 3000` (5000 once the job is terminal), then a snapshot and updates as',
  '`id: <seq>` / `event: progress` / `data: <ProgressEvent JSON: analysisId, seq, status, stages, errorCode, errorMessage, replay?, at>`.',
  'Other events: `done` (`{ status }`, terminal job; the stream then ends), `stale` (`{ analysisId, heartbeatAgeMs }`),',
  '`gone` (`{ analysisId }`), `reconnect` (`{ reason: "max-age" }`, after 10 minutes), `error` (`{ message }`).',
  'Comment lines `: heartbeat` every 15 s. Last-Event-ID (seq) is honoured: the snapshot is always sent, then only newer events.',
].join(' ');
const SSE_LEGACY = [
  'Server-sent events in the legacy UI shape. Each `progress` frame is rewritten into an unnamed frame',
  '`id: <seq>` / `data: { status (legacy: queued|running|done|failed), error?, stages, recStatus: [recommendationId, quality][], progress: { recId, done, total } | null }`.',
  'The other named events (`done`, `stale`, `gone`, `reconnect`, `error`), `retry:` and `: heartbeat` lines pass through unchanged.',
  'The stream ends at a terminal status; the UI reconnects (retry 5 s) to pick up replay progress.',
].join(' ');

export const OPERATIONS: Operation[] = [
  /* ---------------------------------------------------------------- ops (also at the root) */
  {
    router: 'ops',
    method: 'get',
    path: '/health',
    tag: 'Operations',
    summary: 'Liveness',
    auth: 'public',
    ok: { 200: json(S.HealthResponse, 'The process is up.') },
    description: "Under /api this ops route shadows the API router's own /health ({ ok: true }), which is therefore unreachable.",
  },
  {
    router: 'ops',
    method: 'get',
    path: '/ready',
    tag: 'Operations',
    summary: 'Readiness (database, and Redis when configured)',
    auth: 'public',
    ok: { 200: json(S.ReadyResponse, 'Ready.'), 503: json(S.ReadyResponse, 'Not ready: a dependency check failed.') },
  },
  {
    router: 'ops',
    method: 'get',
    path: '/metrics',
    tag: 'Operations',
    summary: 'Prometheus metrics (job counts by status, uptime, queue mode)',
    description:
      'Open in development. When ARCWISE_METRICS_TOKEN is set it requires `Authorization: Bearer <token>`. In production without a token it is disabled (404).',
    auth: 'metrics',
    ok: {
      200: text('Prometheus text exposition (text/plain; version=0.0.4). No user data.'),
      401: text('`unauthorized` (token set and not presented or wrong).'),
      404: text('`not found` (production without a token).'),
    },
  },

  /* ---------------------------------------------------------------- docs */
  {
    router: 'docs',
    method: 'get',
    path: '/openapi.json',
    tag: 'Docs',
    summary: 'This OpenAPI 3.1 document',
    auth: 'public',
    ok: { 200: { description: 'OpenAPI 3.1 document.', content: { 'application/json': { schema: { type: 'object' } } } } },
  },
  {
    router: 'docs',
    method: 'get',
    path: '/docs',
    tag: 'Docs',
    summary: 'Interactive API documentation (Swagger UI)',
    auth: 'public',
    ok: { 200: text('HTML page; its assets are served under the same path.', 'text/html') },
  },

  /* ---------------------------------------------------------------- auth */
  {
    router: 'auth',
    method: 'post',
    path: '/signup',
    tag: 'Auth',
    summary: 'Create an account with email and password, and sign in',
    description: 'Sets the session cookie. Every attempt counts toward a per-IP signup throttle. Validation failures carry no details.',
    auth: 'public',
    body: S.SignupBody,
    bodyLimit: '10kb',
    ok: { 200: json(S.AuthSuccessResponse, 'Signed up and signed in (Set-Cookie: session).') },
    errors: [400, 409],
  },
  {
    router: 'auth',
    method: 'post',
    path: '/login',
    tag: 'Auth',
    summary: 'Sign in with email and password',
    description:
      'Sets the session cookie. Unknown email, wrong password, GitHub-only account and malformed body all fail with the same 401 message. Per-IP and per-account throttling (429 with Retry-After).',
    auth: 'public',
    body: S.LoginBody,
    bodyLimit: '10kb',
    ok: { 200: json(S.AuthSuccessResponse, 'Signed in (Set-Cookie: session).') },
    errors: [401],
  },
  {
    router: 'auth',
    method: 'post',
    path: '/logout',
    tag: 'Auth',
    summary: 'End the session',
    auth: 'public',
    ok: { 200: json(S.OkResponse, 'When the client accepts JSON. The session cookie is cleared.'), 303: redirect('Otherwise, to /.') },
  },
  {
    router: 'auth',
    method: 'post',
    path: '/guest',
    tag: 'Auth',
    summary: 'Sign in as a private guest (only when ARCWISE_GUEST=1)',
    auth: 'public',
    query: z.object({ next: z.string().optional().describe('Same-site path to go to afterwards.') }),
    ok: {
      303: redirect('Guest session created (Set-Cookie: session); redirects to `next`.'),
      404: { description: 'Guest access is off (empty body).' },
    },
  },
  {
    router: 'auth',
    method: 'get',
    path: '/github',
    tag: 'Auth',
    summary: 'Start GitHub OAuth',
    auth: 'public',
    query: z.object({ next: z.string().optional().describe('Same-site path to go to after sign-in.') }),
    ok: { 302: redirect('To GitHub (sets a signed, short-lived state cookie), or to /?auth=not-configured.') },
  },
  {
    router: 'auth',
    method: 'get',
    path: '/github/callback',
    tag: 'Auth',
    summary: 'GitHub OAuth callback',
    auth: 'public',
    query: z.object({ code: z.string().optional(), state: z.string().optional() }),
    ok: { 302: redirect('Signed in: to the saved `next`. Failed or invalid state: to /?auth=failed.') },
  },

  /* ---------------------------------------------------------------- api: public */
  {
    router: 'api',
    method: 'get',
    path: '/me',
    tag: 'Account',
    summary: 'The signed-in user (or null) and which sign-in methods are available',
    auth: 'public',
    ok: { 200: json(S.MeResponse, 'Current user.') },
  },
  {
    router: 'api',
    method: 'get',
    path: '/config',
    tag: 'Account',
    summary: 'Server capabilities, settings and pricing status',
    auth: 'public',
    ok: { 200: json(S.ConfigResponse, 'Configuration.') },
  },
  {
    router: 'api',
    method: 'get',
    path: '/reports/:vid',
    tag: 'Reports',
    summary: 'A completed validation report, shareable by link',
    description: 'Public by design: the id is a random UUID. Returns the report and the recommendation title, never source.',
    auth: 'public',
    params: S.ReportParams,
    validated: true,
    ok: { 200: json(S.ReportResponse, 'The report.') },
    errors: [404],
  },

  /* ---------------------------------------------------------------- api: signed in */
  {
    router: 'api',
    method: 'get',
    path: '/repos',
    tag: 'Account',
    summary: "The user's public GitHub repositories",
    description: 'Empty for accounts not linked to GitHub.',
    auth: 'session',
    ok: { 200: json(z.array(S.RepoResponse), 'Repositories (private ones are filtered out).') },
    errors: [502],
  },
  {
    router: 'api',
    method: 'get',
    path: '/settings',
    tag: 'Account',
    summary: 'User settings',
    auth: 'session',
    ok: { 200: json(S.SettingsResponse, 'Settings (defaults when never saved).') },
  },
  {
    router: 'api',
    method: 'put',
    path: '/settings',
    tag: 'Account',
    summary: 'Update user settings (merge: omitted fields are kept)',
    auth: 'session',
    body: S.SettingsBody,
    validated: true,
    ok: { 200: json(S.SettingsResponse, 'The saved settings.') },
  },
  {
    router: 'api',
    method: 'get',
    path: '/branches',
    tag: 'Analyses',
    summary: 'Branches of a public GitHub repository (git ls-remote)',
    auth: 'session',
    query: S.BranchesQuery,
    validated: true,
    ok: { 200: json(S.BranchesResponse, 'Branches and the default branch.') },
    errors: [422, 502],
  },
  {
    router: 'api',
    method: 'get',
    path: '/pricing',
    tag: 'Account',
    summary: 'The model price registry',
    auth: 'session',
    ok: { 200: json(S.PricingResponse, 'Prices, freshness and verification status.') },
  },

  /* ---------------------------------------------------------------- analyses */
  {
    router: 'api',
    method: 'get',
    path: '/analyses',
    tag: 'Analyses',
    summary: "List the user's analyses, newest first (cursor pagination)",
    auth: 'session',
    query: S.ListAnalysesPageQuery,
    validated: true,
    describeMount: m =>
      m === '/api'
        ? 'Legacy shape: a bare array of summaries; the next cursor (if any) is in the X-Next-Cursor response header. Default limit 100. `repo` is accepted but not applied.'
        : 'Returns { items, nextCursor }. Default limit 25. `repo` is accepted but not applied.',
    ok: m =>
      m === '/api'
        ? {
            200: json(z.array(S.AnalysisSummaryResponse), 'One page of summaries.', {
              'X-Next-Cursor': { description: 'Opaque cursor for the next page; absent on the last page.', schema: { type: 'string' } },
            }),
          }
        : { 200: json(S.AnalysisPageV1, 'One page.') },
  },
  {
    router: 'api',
    method: 'post',
    path: '/analyses',
    tag: 'Analyses',
    summary: 'Start an analysis of a GitHub repository or a sample project (idempotent with Idempotency-Key)',
    description:
      'Exactly one of repoUrl and fixture. Nothing is sent to a model unless consentSendToLlm is true. Per-user create limit (429). An invalid Idempotency-Key is a 400.',
    auth: 'session',
    headers: z.object({
      'idempotency-key': z
        .string()
        .regex(/^[A-Za-z0-9._:-]{8,128}$/)
        .optional()
        .describe('Replaying the same key returns the same analysis with created: false.'),
    }),
    body: S.CreateAnalysisBody,
    validated: true,
    ok: {
      202: json(S.CreateAnalysisResponse, 'Created and queued.'),
      200: json(S.CreateAnalysisResponse, 'Already created by an earlier request with the same Idempotency-Key.'),
    },
  },
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id',
    tag: 'Analyses',
    summary: 'The whole analysis document (legacy shape)',
    auth: 'session',
    params: S.IdParam,
    validated: true,
    ok: { 200: json(S.AnalysisDocument, 'The analysis.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'delete',
    path: '/analyses/:id',
    tag: 'Analyses',
    summary: 'Delete an analysis permanently (findings, call sites, experiments, stored source)',
    auth: 'session',
    params: S.IdParam,
    validated: true,
    ok: { 200: json(S.DeleteAnalysisResponse, 'Deleted (a running job is cancelled first).') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'post',
    path: '/analyses/:id/cancel',
    tag: 'Analyses',
    summary: 'Request cancellation of a queued or running analysis',
    auth: 'session',
    params: S.IdParam,
    validated: true,
    ok: { 200: json(S.CancelAnalysisResponse, 'Current job status (no-op for a finished job).') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id/events',
    tag: 'Analyses',
    summary: 'Live progress (server-sent events)',
    auth: 'session',
    params: S.IdParam,
    headers: z.object({ 'last-event-id': z.string().optional().describe('Last seq received; resume after it.') }),
    validated: true,
    describeMount: m => (m === '/api' ? SSE_LEGACY : SSE_V1),
    ok: { 200: text('Event stream (see the description).', 'text/event-stream') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id/source',
    tag: 'Analysis readers',
    summary: 'Redacted source of one file',
    auth: 'session',
    params: S.IdParam,
    query: S.SourceQuery,
    validated: true,
    ok: { 200: json(S.SourceTextResponse, 'File text.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id/files',
    tag: 'Analysis readers',
    summary: 'Files of an analysis (cursor pagination)',
    auth: 'session',
    params: S.IdParam,
    query: S.FilesQuery,
    validated: true,
    ok: { 200: json(S.FilesPageResponse, 'One page of files; pass nextCursor back as cursor.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id/edges',
    tag: 'Analysis readers',
    summary: 'Dependency edges of an analysis (cursor pagination)',
    auth: 'session',
    params: S.IdParam,
    query: S.PageQuery,
    validated: true,
    ok: { 200: json(S.EdgesPageResponse, 'One page of edges; pass nextCursor back as cursor.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id/graph',
    tag: 'Analysis readers',
    summary: 'Graph summary (counts, layers, languages, fan-in/out)',
    auth: 'session',
    params: S.IdParam,
    validated: true,
    ok: { 200: json(S.GraphSummaryResponse, 'Summary.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'patch',
    path: '/analyses/:id/findings/:fid',
    tag: 'Analysis readers',
    summary: 'Triage a finding (accepted, false_positive, fixed, or null to clear)',
    description: 'Stored per repository and fingerprint, so it carries over to later analyses of the same repository.',
    auth: 'session',
    params: S.FindingParams,
    body: S.FindingFeedbackBody,
    validated: true,
    ok: { 200: json(S.FindingFeedbackResponse, "The analysis's triage map.") },
    errors: [404],
  },
  {
    router: 'api',
    method: 'patch',
    path: '/analyses/:id/callsites',
    tag: 'Cost edits',
    summary: 'Set the monthly call volume of one call site and recompute costs',
    auth: 'session',
    params: S.IdParam,
    body: S.CallSiteVolumeEditBody,
    validated: true,
    ok: { 200: json(S.AnalysisDocument, 'The re-assembled analysis.') },
    errors: [404, 409],
  },
  {
    router: 'api',
    method: 'post',
    path: '/analyses/:id/usage',
    tag: 'Cost edits',
    summary: 'Import provider usage (OpenAI/Anthropic CSV, Langfuse, Helicone, OpenTelemetry GenAI JSON)',
    auth: 'session',
    params: S.IdParam,
    body: S.UsageImportBody,
    validated: true,
    ok: { 200: json(S.UsageImportResponse, 'The re-assembled analysis and which models matched.') },
    errors: [404, 409],
  },
  {
    router: 'api',
    method: 'post',
    path: '/analyses/:id/optimise',
    tag: 'Cost edits',
    summary: "Rewrite a call site's system prompt to be shorter",
    description:
      "Uses the server's model only when the analysis was created with consentSendToLlm; otherwise rule-based. Per-process limit of 20 per 10 minutes (shared with replay starts).",
    auth: 'session',
    params: S.IdParam,
    body: S.OptimiseBody,
    validated: true,
    ok: { 200: json(S.OptimiseResponse, 'The rewrite and the re-assembled analysis.') },
    errors: [404, 409],
  },

  /* ---------------------------------------------------------------- quality gate */
  {
    router: 'api',
    method: 'get',
    path: '/analyses/:id/keys',
    tag: 'Quality gate',
    summary: 'Which provider keys are stored for replays (never the keys)',
    auth: 'session',
    params: S.IdParam,
    validated: true,
    ok: { 200: json(S.KeyStatusResponse, 'Key status.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'put',
    path: '/analyses/:id/keys',
    tag: 'Quality gate',
    summary: 'Store (sealed) or delete a provider key',
    description: '400 when the server has no ARCWISE_ENCRYPTION_KEY and a key is sent. Keys are stored per user, not per analysis.',
    auth: 'session',
    params: S.IdParam,
    body: S.AnalysisProviderKeyBody,
    validated: true,
    ok: { 200: json(S.KeyStatusResponse, 'Key status after the change.') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'post',
    path: '/analyses/:id/recommendations/:rid/estimate',
    tag: 'Quality gate',
    summary: 'Estimate the cost of a replay validation',
    auth: 'session',
    params: S.RecommendationParams,
    body: S.ReplayEstimateBody,
    validated: true,
    ok: { 200: json(S.ReplayEstimateResponse, 'Estimate in USD (n is clamped to the minimum input count).') },
    errors: [404],
  },
  {
    router: 'api',
    method: 'post',
    path: '/analyses/:id/recommendations/:rid/validate',
    tag: 'Quality gate',
    summary: 'Start a replay validation (runs in the background)',
    description:
      "Replays run on the user's own provider key (body `key`, else the stored one). Inputs: JSONL with an `input` field per line, or synthetic (needs consent). Progress arrives on the events stream. Per-process limit of 20 per 10 minutes.",
    auth: 'session',
    params: S.RecommendationParams,
    body: S.EvaluationStartBody,
    validated: true,
    ok: { 202: json(S.ReplayStartedResponse, 'Started.') },
    errors: [404, 409, 422],
  },
];

/* ------------------------------------------------------------------ status bookkeeping */

const RATE_LIMITED_PATHS = new Set(['post /analyses', 'post /analyses/:id/optimise', 'post /analyses/:id/recommendations/:rid/validate']);
const CONFLICT_TEXT: Record<string, string> = {
  'post /signup': 'CONFLICT: an account with this email already exists.',
  'patch /analyses/:id/callsites': NOT_FINISHED_409,
  'post /analyses/:id/usage': NOT_FINISHED_409,
  'post /analyses/:id/optimise': NOT_FINISHED_409,
  'post /analyses/:id/recommendations/:rid/validate': 'CONFLICT: a replay is already running for this recommendation.',
};
const UNPROCESSABLE_TEXT: Record<string, string> = {
  'get /branches': 'UNPROCESSABLE: GitHub could not find the repository.',
  'post /analyses/:id/recommendations/:rid/validate': 'UNPROCESSABLE: this recommendation cannot be replayed automatically.',
};

/** Every error status an operation can produce: its own plus those implied by the middleware in front of it. */
export function errorStatuses(op: Operation): number[] {
  const s = new Set<number>(op.errors ?? []);
  const writes = op.method !== 'get';
  if (op.validated) s.add(400);
  if (op.auth === 'session') s.add(401);
  if (writes) s.add(403); // requireSameOrigin on every state-changing request
  if (op.body) {
    s.add(400); // malformed JSON ("The request body is not valid JSON.")
    s.add(413);
  }
  if (op.router === 'api') s.add(429); // general per-IP limiter on the API router
  if (op.router === 'auth' && op.method === 'post') s.add(429); // per-IP auth limiter
  if (op.path === '/analyses/:id/events') s.add(429); // 5 concurrent streams per user
  s.add(500);
  return [...s].sort((a, b) => a - b);
}

function errorText(op: Operation, status: number): string {
  const key = `${op.method} ${op.path}`;
  if (status === 404 && op.path.startsWith('/analyses/:id')) return ANALYSIS_404;
  if (status === 409) return CONFLICT_TEXT[key] ?? ERROR_TEXT[409];
  if (status === 422) return UNPROCESSABLE_TEXT[key] ?? ERROR_TEXT[422];
  if (status === 401 && op.path === '/login') return 'UNAUTHENTICATED: that email and password do not match an account.';
  if (status === 413) return `${ERROR_TEXT[413]} Limit: ${op.bodyLimit ?? '25mb'}.`;
  if (status === 429 && op.path === '/analyses/:id/events') return 'RATE_LIMITED: too many open live connections (5 per user per process).';
  if (status === 429 && RATE_LIMITED_PATHS.has(key)) return `${ERROR_TEXT[429]} This route also has its own per-user limit.`;
  return ERROR_TEXT[status] ?? 'Error.';
}

/** OpenAPI path for an Express path: /analyses/:id -> /analyses/{id} */
export const toOpenApiPath = (p: string): string => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

const opId = (mount: string, op: Operation): string => {
  const prefix = mount === '/api/v1' ? 'v1' : mount === '/api' ? 'ui' : mount === '' ? 'root' : 'auth';
  const words = op.path
    .split('/')
    .filter(Boolean)
    .map(w => w.replace(/^:/, 'by-').replace(/\.json$/, '-json'))
    .join('-')
    .split(/[-_.]/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return `${prefix}_${op.method}${words || 'Root'}`;
};

/* ------------------------------------------------------------------ document */

const DESCRIPTION = `The Arcwise HTTP API. Generated from the zod schemas the routes validate with (server/api/schemas.ts).

**Mounts.** The JSON API is mounted at \`/api/v1\` (versioned) and \`/api\` (the paths the current UI calls). They are the same
router and differ only in two places: \`GET /analyses\` (\`/api\`: bare array + \`X-Next-Cursor\` header; \`/api/v1\`: \`{ items, nextCursor }\`)
and \`GET /analyses/{id}/events\` (\`/api\`: legacy unnamed frames; \`/api/v1\`: named \`progress\` frames). Operations under \`/api\` are tagged
"UI mount (/api)". \`/health\`, \`/ready\` and \`/metrics\` are also served at the root.

**Auth.** A session cookie (\`aw_session\`; \`__Host-aw_session\` in production), set by \`/auth/signup\`, \`/auth/login\`, GitHub OAuth
or guest access. Operations marked with the sessionCookie scheme answer 401 without it.

**Same-origin.** Every POST/PUT/PATCH/DELETE (including /auth) must come from the same origin: \`Sec-Fetch-Site: cross-site|same-site\` is
refused, a present Origin (or else Referer) must match the Host, and a request with neither that carries a session cookie is refused (403).
Non-browser clients without a cookie are allowed. There is no CORS.

**Ownership.** Another user's analysis is a 404, never a 403.

**Errors.** One shape: \`{ "error": { "code", "message", "requestId", "details"? } }\`. Every response carries \`X-Request-Id\`.

**Rate limits.** Per IP on /api (300/min) and on POST /auth/* (20/15 min); per user on POST /analyses (10/hour); 20 per 10 minutes per
process for optimise and replay starts; 5 concurrent event streams per user. 429 responses carry Retry-After and draft-8 RateLimit headers.

**Pagination.** Opaque keyset cursors: pass \`nextCursor\` (or \`X-Next-Cursor\`) back as \`cursor\`. Known issue: a malformed cursor
currently answers 500 INTERNAL (the data layer's INVALID_CURSOR error is not mapped to a 400 yet).`;

let cached: ReturnType<OpenApiGeneratorV31['generateDocument']> | null = null;

/** Builds (once) and returns the OpenAPI 3.1 document. Pure: depends on no environment value. */
export function openApiDocument(): ReturnType<OpenApiGeneratorV31['generateDocument']> {
  if (cached) return cached;
  const registry = new OpenAPIRegistry();
  const ErrorRef = registry.register('Error', S.ErrorResponse);
  const AnalysisRef = registry.register('Analysis', S.AnalysisDocument);
  // Named components for the shapes referenced more than once, so the document stays readable.
  const named = new Map<ZodTypeAny, ZodTypeAny>([[S.AnalysisDocument, AnalysisRef]]);
  for (const [name, schema] of [
    ['AnalysisSummary', S.AnalysisSummaryResponse],
    ['Settings', S.SettingsResponse],
    ['KeyStatus', S.KeyStatusResponse],
    ['AuthSuccess', S.AuthSuccessResponse],
  ] as const)
    named.set(schema, registry.register(name, schema));

  registry.registerComponent('securitySchemes', 'sessionCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'aw_session',
    description: 'Session cookie (HttpOnly, SameSite=Lax). Named __Host-aw_session in production.',
  });
  registry.registerComponent('securitySchemes', 'metricsBearer', {
    type: 'http',
    scheme: 'bearer',
    description: 'ARCWISE_METRICS_TOKEN, when the server sets one.',
  });

  const swap = (r: ResponseConfig): ResponseConfig => {
    const media = r.content?.['application/json'];
    if (!media) return r;
    const ref = named.get(media.schema as ZodTypeAny);
    if (ref) return { ...r, content: { 'application/json': { schema: ref } } };
    // Arrays of a named item: keep the array, reference the item.
    const def = (media.schema as { _def?: { typeName?: string; type?: ZodTypeAny } })._def;
    if (def?.typeName === 'ZodArray' && def.type && named.has(def.type))
      return { ...r, content: { 'application/json': { schema: z.array(named.get(def.type) as ZodTypeAny) } } };
    return r;
  };

  for (const op of OPERATIONS) {
    for (const mount of MOUNTS[op.router]) {
      const ok = typeof op.ok === 'function' ? op.ok(mount) : op.ok;
      const responses: RouteConfig['responses'] = {};
      for (const [status, r] of Object.entries(ok)) responses[status] = swap(r);
      for (const status of errorStatuses(op)) {
        if (responses[status]) continue;
        responses[status] = {
          description: errorText(op, status),
          ...(status === 429 ? { headers: { 'Retry-After': { description: 'Seconds to wait.', schema: { type: 'integer' } } } } : {}),
          content: { 'application/json': { schema: ErrorRef } },
        };
      }
      const extra = op.describeMount?.(mount);
      const tags = mount === '/api' && op.router === 'api' ? ['UI mount (/api)'] : [op.tag];
      registry.registerPath({
        method: op.method,
        path: mount + toOpenApiPath(op.path),
        operationId: opId(mount, op),
        summary: op.summary,
        ...(op.description || extra ? { description: [op.description, extra].filter(Boolean).join('\n\n') } : {}),
        tags,
        security: op.auth === 'session' ? [{ sessionCookie: [] }] : op.auth === 'metrics' ? [{}, { metricsBearer: [] }] : [],
        request: {
          ...(op.params ? { params: op.params } : {}),
          ...(op.query ? { query: op.query } : {}),
          ...(op.headers ? { headers: op.headers } : {}),
          ...(op.body ? { body: { required: true, content: { 'application/json': { schema: op.body } } } } : {}),
        },
        responses,
      });
    }
  }

  cached = new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: { title: 'Arcwise API', version: '1.0.0', description: DESCRIPTION },
    servers: [{ url: '/', description: 'This server' }],
    tags: [
      { name: 'Account', description: 'Current user, settings, configuration, pricing.' },
      { name: 'Analyses', description: 'Create, list, read, cancel, delete; live progress.' },
      { name: 'Analysis readers', description: 'Paged and per-file reads; finding triage.' },
      { name: 'Cost edits', description: 'Volume, usage import, prompt rewrite (analysis must be finished).' },
      { name: 'Quality gate', description: 'Provider keys, replay estimates and replay validation.' },
      { name: 'Reports', description: 'Shareable validation reports.' },
      { name: 'Auth', description: 'Sign-up, sign-in, sign-out, GitHub OAuth, guest.' },
      { name: 'Operations', description: 'Liveness, readiness, metrics. Also served at the root.' },
      { name: 'Docs', description: 'This document and its viewer.' },
      {
        name: 'UI mount (/api)',
        description: 'The same API at /api, as called by the current UI. See the description for the two differences.',
      },
    ],
  });
  return cached;
}
