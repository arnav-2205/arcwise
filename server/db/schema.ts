/**
 * PostgreSQL schema (Drizzle). Every table answers a concrete requirement; every index names the query it serves.
 * Runs unchanged on node-postgres (Neon) and PGlite. Migrations are generated from this file: `npm run db:generate`.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();
const num = (name: string) => numeric(name, { mode: 'number' });

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => 'bytea',
  fromDriver: v => Buffer.from(v),
  toDriver: v => v,
});

export const repoSourceEnum = pgEnum('repo_source', ['github', 'sample']);
export const analysisStatusEnum = pgEnum('analysis_status', ['queued', 'running', 'completed', 'failed', 'cancelled']);
export const findingKindEnum = pgEnum('finding_kind', ['confirmed', 'potential']);
export const findingSourceEnum = pgEnum('finding_source', ['rule', 'llm']);
export const feedbackStatusEnum = pgEnum('feedback_status', ['accepted', 'false_positive', 'fixed']);
export const costBasisEnum = pgEnum('cost_basis', ['estimated', 'measured']);
export const recStatusEnum = pgEnum('recommendation_status', ['estimated', 'testing', 'validated', 'inconclusive', 'failed']);
export const experimentStatusEnum = pgEnum('experiment_status', ['queued', 'running', 'completed', 'failed']);
export const decisionEnum = pgEnum('experiment_decision', ['validated', 'inconclusive', 'failed']);
export const providerEnum = pgEnum('provider', ['openai', 'anthropic']);

export const users = pgTable(
  'users',
  {
    id: id(),
    /** Always stored lowercase (the repository normalises; the CHECK makes it a database guarantee). */
    email: text('email').unique(),
    name: text('name'),
    passwordHash: text('password_hash'),
    githubId: text('github_id').unique(),
    avatarUrl: text('avatar_url'),
    createdAt: createdAt(),
  },
  t => [
    check('users_identity_chk', sql`${t.email} IS NOT NULL OR ${t.githubId} IS NOT NULL`),
    check('users_email_lower_chk', sql`${t.email} IS NULL OR ${t.email} = lower(${t.email})`),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    userAgent: text('user_agent'),
  },
  t => [
    // deleteAllSessions(userId): DELETE FROM sessions WHERE user_id = $1
    index('sessions_user_idx').on(t.userId),
    // deleteExpiredSessions(now): DELETE FROM sessions WHERE expires_at < $1
    index('sessions_expires_idx').on(t.expiresAt),
  ],
);

export const repositories = pgTable(
  'repositories',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    source: repoSourceEnum('source').notNull(),
    owner: text('owner').notNull(),
    name: text('name').notNull(),
  },
  // upsertRepository: INSERT ... ON CONFLICT (user_id, source, owner, name); also serves WHERE user_id = $1 lookups.
  t => [uniqueIndex('repositories_user_source_owner_name_uq').on(t.userId, t.source, t.owner, t.name)],
);

export const analyses = pgTable(
  'analyses',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    commitSha: text('commit_sha'),
    status: analysisStatusEnum('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    seq: bigint('seq', { mode: 'number' }).notNull().default(0),
    stages: jsonb('stages')
      .$type<unknown[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    workerId: text('worker_id'),
    idempotencyKey: text('idempotency_key'),
    overview: jsonb('overview').$type<unknown>(),
    graphMetrics: jsonb('graph_metrics').$type<unknown>(),
    flows: jsonb('flows').$type<unknown>(),
    warnings: jsonb('warnings').$type<unknown>(),
    llmUsage: jsonb('llm_usage').$type<unknown>(),
    pricingSnapshot: jsonb('pricing_snapshot').$type<unknown>(),
    changes: jsonb('changes').$type<unknown>(),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    heartbeatAt: ts('heartbeat_at'),
    finishedAt: ts('finished_at'),
  },
  t => [
    // createAnalysis: INSERT ... ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
    uniqueIndex('analyses_user_idempotency_uq')
      .on(t.userId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    // listForUser: WHERE user_id = $1 [AND status..] ORDER BY created_at DESC, id DESC with a keyset (created_at, id) < ($c, $i)
    index('analyses_user_created_idx').on(t.userId, t.createdAt.desc(), t.id.desc()),
    // previousForRepository / listForUser({repositoryId}): WHERE repository_id = $1 ORDER BY created_at DESC
    index('analyses_repo_created_idx').on(t.repositoryId, t.createdAt.desc()),
    // JobStateStore.findStale / recovery scan: WHERE status IN ('queued','running') (tiny partial index)
    index('analyses_active_idx')
      .on(t.status, t.heartbeatAt)
      .where(sql`${t.status} IN ('queued','running')`),
  ],
);

export const sourceFiles = pgTable(
  'source_files',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    language: text('language').notNull(),
    parser: text('parser').notNull(),
    loc: integer('loc').notNull().default(0),
    contentHash: text('content_hash'),
    layer: text('layer'),
    summary: text('summary'),
    plain: text('plain'),
    summarySource: text('summary_source'),
    sideEffects: text('side_effects')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    inCycle: boolean('in_cycle').notNull().default(false),
    isTest: boolean('is_test').notNull().default(false),
    parseErrors: integer('parse_errors').notNull().default(0),
    skipped: text('skipped'),
  },
  // listFiles / getFile: WHERE analysis_id = $1 [AND path = $2] ORDER BY path (keyset on path); also the unique key for path lookups.
  t => [uniqueIndex('source_files_analysis_path_uq').on(t.analysisId, t.path)],
);

export const sourceContents = pgTable('source_contents', {
  fileId: uuid('file_id')
    .primaryKey()
    .references(() => sourceFiles.id, { onDelete: 'cascade' }),
  contentGz: bytea('content_gz').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
});

export const codeSymbols = pgTable(
  'code_symbols',
  {
    id: id(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => sourceFiles.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    isAsync: boolean('is_async').notNull().default(false),
    isExported: boolean('is_exported').notNull().default(false),
    parent: text('parent'),
  },
  // getFile: SELECT ... FROM code_symbols WHERE file_id = $1 ORDER BY start_line
  t => [index('code_symbols_file_idx').on(t.fileId)],
);

export const dependencyEdges = pgTable(
  'dependency_edges',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    fromFileId: uuid('from_file_id')
      .notNull()
      .references(() => sourceFiles.id, { onDelete: 'cascade' }),
    toFileId: uuid('to_file_id').references(() => sourceFiles.id, { onDelete: 'cascade' }),
    specifier: text('specifier').notNull(),
    kind: text('kind').notNull(),
    certainty: text('certainty').notNull(),
    externalPackage: text('external_package'),
    typeOnly: boolean('type_only').notNull().default(false),
    line: integer('line').notNull().default(0),
  },
  t => [
    // listEdges({fromPath}) and graph out-degree: WHERE analysis_id = $1 AND from_file_id = $2
    index('edges_analysis_from_idx').on(t.analysisId, t.fromFileId),
    // listEdges({toPath}) and fan-in: WHERE analysis_id = $1 AND to_file_id = $2
    index('edges_analysis_to_idx').on(t.analysisId, t.toFileId),
    // graphSummary top external packages: GROUP BY external_package WHERE analysis_id = $1 AND external_package IS NOT NULL
    index('edges_analysis_external_idx')
      .on(t.analysisId, t.externalPackage)
      .where(sql`${t.externalPackage} IS NOT NULL`),
  ],
);

export const findings = pgTable(
  'findings',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id').references(() => sourceFiles.id, { onDelete: 'set null' }),
    filePath: text('file_path').notNull(),
    ruleId: text('rule_id').notNull(),
    ruleSlug: text('rule_slug'),
    title: text('title').notNull(),
    severity: text('severity').notNull(),
    confidence: text('confidence').notNull(),
    kind: findingKindEnum('kind').notNull().default('potential'),
    category: text('category').notNull(),
    source: findingSourceEnum('source').notNull().default('rule'),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    evidence: text('evidence')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    why: text('why').notNull().default(''),
    remediation: text('remediation'),
    cwe: text('cwe'),
    fix: jsonb('fix').$type<unknown>(),
    note: text('note'),
    fingerprint: text('fingerprint').notNull(),
  },
  t => [
    // Dedupe per analysis and feedback join: WHERE analysis_id = $1 AND fingerprint = $2
    uniqueIndex('findings_analysis_fingerprint_uq').on(t.analysisId, t.fingerprint),
    // listFindings: WHERE analysis_id = $1 [AND severity = $2] ORDER BY severity rank
    index('findings_analysis_severity_idx').on(t.analysisId, t.severity),
  ],
);

export const findingFeedback = pgTable(
  'finding_feedback',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    status: feedbackStatusEnum('status').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  // listFeedback: WHERE user_id = $1 AND repository_id = $2 (primary key prefix) ; upsert on the full key.
  t => [primaryKey({ columns: [t.userId, t.repositoryId, t.fingerprint] })],
);

export const llmCallSites = pgTable(
  'llm_call_sites',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    filePath: text('file_path').notNull(),
    fn: text('fn').notNull(),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    provider: text('provider').notNull(),
    api: text('api').notNull(),
    model: text('model').notNull(),
    modelResolved: text('model_resolved').notNull(),
    inLoop: boolean('in_loop').notNull().default(false),
    maxTokens: integer('max_tokens'),
    streaming: boolean('streaming').notNull().default(false),
    tools: boolean('tools').notNull().default(false),
    hasTimeout: boolean('has_timeout').notNull().default(false),
    hasRetry: boolean('has_retry').notNull().default(false),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    outputTokensSource: text('output_tokens_source').notNull(),
    callsPerMonth: num('calls_per_month').notNull().default(0),
    callsSource: text('calls_source').notNull(),
    costBasis: costBasisEnum('cost_basis').notNull().default('estimated'),
    monthlyCostUsd: num('monthly_cost_usd'),
    flags: text('flags')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    quality: text('quality').notNull(),
    promptId: uuid('prompt_id').references(() => prompts.id, { onDelete: 'set null' }),
  },
  // listCallSites: WHERE analysis_id = $1 ORDER BY monthly_cost_usd DESC
  t => [index('call_sites_analysis_idx').on(t.analysisId)],
);

export const prompts = pgTable(
  'prompts',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    filePath: text('file_path').notNull(),
    line: integer('line').notNull().default(0),
    textRedacted: text('text_redacted').notNull(),
    tokens: integer('tokens').notNull().default(0),
    isStatic: boolean('static').notNull().default(true),
    source: text('source').notNull().default(''),
  },
  // listPrompts: WHERE analysis_id = $1
  t => [index('prompts_analysis_idx').on(t.analysisId)],
);

export const recommendations = pgTable(
  'recommendations',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    callSiteId: uuid('call_site_id')
      .notNull()
      .references(() => llmCallSites.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    detail: text('detail').notNull().default(''),
    savingLow: num('saving_low'),
    savingHigh: num('saving_high'),
    assumptions: jsonb('assumptions').$type<unknown>(),
    qualityRisk: text('quality_risk').notNull(),
    confidence: text('confidence'),
    status: recStatusEnum('status').notNull().default('estimated'),
    change: jsonb('change').$type<unknown>(),
    candidate: jsonb('candidate').$type<unknown>(),
    replayable: boolean('replayable').notNull().default(false),
  },
  t => [
    // listRecommendations: WHERE analysis_id = $1
    index('recommendations_analysis_idx').on(t.analysisId),
    // per-call-site recommendations lookup: WHERE call_site_id = $1
    index('recommendations_call_site_idx').on(t.callSiteId),
  ],
);

export const evaluationExperiments = pgTable(
  'evaluation_experiments',
  {
    id: id(),
    recommendationId: uuid('recommendation_id')
      .notNull()
      .references(() => recommendations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: experimentStatusEnum('status').notNull().default('queued'),
    inputsSource: text('inputs_source').notNull(),
    nSubmitted: integer('n_submitted').notNull().default(0),
    config: jsonb('config').$type<unknown>(),
    decision: decisionEnum('decision'),
    reason: text('reason'),
    method: text('method'),
    nUsable: integer('n_usable'),
    minN: integer('min_n'),
    meanDiff: num('mean_diff'),
    ciLow: num('ci_low'),
    ciHigh: num('ci_high'),
    deltaMargin: num('delta_margin'),
    alpha: num('alpha'),
    seed: bigint('seed', { mode: 'number' }),
    baselineMean: num('baseline_mean'),
    candidateMean: num('candidate_mean'),
    latency: jsonb('latency').$type<unknown>(),
    cost: jsonb('cost').$type<unknown>(),
    /** Redacted + truncated examples only. Raw inputs are never stored. */
    details: jsonb('details').$type<unknown>(),
    errorMessage: text('error_message'),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
  },
  t => [
    // listForRecommendation: WHERE recommendation_id = $1 ORDER BY created_at DESC
    index('experiments_rec_created_idx').on(t.recommendationId, t.createdAt.desc()),
    // verifiedSavingsLedger / listForUser: WHERE user_id = $1 [AND decision = 'validated'] ORDER BY created_at DESC
    index('experiments_user_created_idx').on(t.userId, t.createdAt.desc()),
  ],
);

export const evaluationSamples = pgTable(
  'evaluation_samples',
  {
    experimentId: uuid('experiment_id')
      .notNull()
      .references(() => evaluationExperiments.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
    baselineScore: num('baseline_score'),
    candidateScore: num('candidate_score'),
    baselineLatencyMs: num('baseline_latency_ms'),
    candidateLatencyMs: num('candidate_latency_ms'),
    baselineCostUsd: num('baseline_cost_usd'),
    candidateCostUsd: num('candidate_cost_usd'),
  },
  // Scores only: never input text (privacy). listSamples: WHERE experiment_id = $1 ORDER BY idx (primary key).
  t => [primaryKey({ columns: [t.experimentId, t.idx] })],
);

export const providerKeys = pgTable(
  'provider_keys',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: providerEnum('provider').notNull(),
    sealed: jsonb('sealed').$type<unknown>().notNull(),
    last4: text('last4').notNull(),
    createdAt: createdAt(),
  },
  // saveKey upsert and getSealedKey: WHERE user_id = $1 AND provider = $2
  t => [uniqueIndex('provider_keys_user_provider_uq').on(t.userId, t.provider)],
);

export const usageImports = pgTable(
  'usage_imports',
  {
    id: id(),
    analysisId: uuid('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    format: text('format').notNull(),
    rows: integer('rows').notNull(),
    importedAt: ts('imported_at').notNull().defaultNow(),
  },
  // listUsageImports: WHERE analysis_id = $1 ORDER BY imported_at
  t => [index('usage_imports_analysis_idx').on(t.analysisId)],
);

export const userSettings = pgTable('user_settings', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  currency: text('currency').notNull(),
  fxRate: num('fx_rate').notNull(),
  fxAsOf: date('fx_as_of', { mode: 'string' }).notNull(),
  defaultDelta: num('default_delta').notNull(),
});

export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    eventType: text('event_type').notNull(),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    requestId: text('request_id'),
    ipHash: text('ip_hash'),
    metadata: jsonb('metadata').$type<unknown>(),
    createdAt: createdAt(),
  },
  t => [
    // listAuditForUser: WHERE user_id = $1 ORDER BY created_at DESC
    index('audit_user_created_idx').on(t.userId, t.createdAt.desc()),
    // listAuditByType (security review): WHERE event_type = $1 ORDER BY created_at DESC
    index('audit_type_created_idx').on(t.eventType, t.createdAt.desc()),
  ],
);

export const schema = {
  users,
  sessions,
  repositories,
  analyses,
  sourceFiles,
  sourceContents,
  codeSymbols,
  dependencyEdges,
  findings,
  findingFeedback,
  llmCallSites,
  prompts,
  recommendations,
  evaluationExperiments,
  evaluationSamples,
  providerKeys,
  usageImports,
  userSettings,
  auditEvents,
};
export type Schema = typeof schema;
