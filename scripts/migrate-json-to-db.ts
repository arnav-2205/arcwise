/**
 * Legacy importer: reads the OLD JSON-file store (`.data/`) and writes the normalised PostgreSQL schema.
 *
 *   npm run db:migrate:legacy -- [--dry-run] [--data-dir <path>] [--trust-legacy-validated]
 *
 * Guarantees
 *  - Idempotent: every id is a deterministic UUIDv5 of the legacy id and every insert is ON CONFLICT DO NOTHING, so a rerun
 *    converges on the same rows (and inserts nothing).
 *  - Read-only on the legacy files: nothing in the data directory is modified, moved or deleted.
 *  - All-or-nothing: the whole import runs in ONE transaction.
 *  - Tolerant: a corrupt or unreadable file is skipped and reported, never fatal.
 *  - `--dry-run` builds the plan and prints counts without opening any database connection.
 *
 * Target: DIRECT_URL || DATABASE_URL, else the local PGlite directory (migrations are applied first).
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { Analysis, CallSite, Finding, GraphNode, Recommendation, Settings, ValidationReport } from '../lib/types';
import { redactSecrets } from '../server/engine/risk/rules';
import { createDatabase, type Db, type DatabaseHandle } from '../server/db/client';
import { runMigrations } from '../server/db/migrate';
import { DEFAULT_SAVE_LIMITS } from '../server/db/repositories/analyses';
import * as t from '../server/db/schema';
import { chunkRows, uuidv5 } from '../server/db/util';

/** Fixed namespace: changing it would change every derived id (and break idempotency with earlier imports). */
export const LEGACY_NAMESPACE = '6f3c2d9a-5b1e-4c77-9a0d-3e8f1b2c4d55';
const id5 = (kind: string, ...parts: string[]): string => uuidv5(`${kind}:${parts.join(':')}`, LEGACY_NAMESPACE);

type Ins<T extends PgTable> = T['$inferInsert'];

export interface LegacyPlan {
  users: Ins<typeof t.users>[];
  repositories: Ins<typeof t.repositories>[];
  analyses: Ins<typeof t.analyses>[];
  sourceFiles: Ins<typeof t.sourceFiles>[];
  sourceContents: Ins<typeof t.sourceContents>[];
  codeSymbols: Ins<typeof t.codeSymbols>[];
  dependencyEdges: Ins<typeof t.dependencyEdges>[];
  findings: Ins<typeof t.findings>[];
  prompts: Ins<typeof t.prompts>[];
  llmCallSites: Ins<typeof t.llmCallSites>[];
  recommendations: Ins<typeof t.recommendations>[];
  evaluationExperiments: Ins<typeof t.evaluationExperiments>[];
  findingFeedback: Ins<typeof t.findingFeedback>[];
  userSettings: Ins<typeof t.userSettings>[];
  providerKeys: Ins<typeof t.providerKeys>[];
  usageImports: Ins<typeof t.usageImports>[];
  /** Files that could not be read/parsed, and data that could not be mapped. Nothing here is fatal. */
  skipped: { file: string; reason: string }[];
  notes: string[];
}

export interface TableCount {
  planned: number;
  inserted: number;
  alreadyPresent: number;
}
export interface ImportReport {
  dryRun: boolean;
  tables: Record<string, TableCount>;
  skipped: { file: string; reason: string }[];
  notes: string[];
}

export interface ImportOptions {
  dataDir: string;
  dryRun?: boolean;
  /** Map legacy `passed: true` validations to decision 'validated'. Default false (see mapDecision). */
  trustLegacyValidated?: boolean;
  /** Redaction applied to legacy prompt text and source before it is written. Defaults to the engine's secret masker. */
  redact?: (text: string) => string;
}

const EMPTY_PLAN = (): LegacyPlan => ({
  users: [],
  repositories: [],
  analyses: [],
  sourceFiles: [],
  sourceContents: [],
  codeSymbols: [],
  dependencyEdges: [],
  findings: [],
  prompts: [],
  llmCallSites: [],
  recommendations: [],
  evaluationExperiments: [],
  findingFeedback: [],
  userSettings: [],
  providerKeys: [],
  usageImports: [],
  skipped: [],
  notes: [],
});

/* ---------- tolerant readers ---------- */

async function readJson(file: string, plan: LegacyPlan, optional = false): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!(optional && code === 'ENOENT')) plan.skipped.push({ file, reason: `unreadable: ${code ?? String(err)}` });
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    plan.skipped.push({ file, reason: `corrupt JSON: ${(err as Error).message}` });
    return undefined;
  }
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const asDate = (v: unknown, plan: LegacyPlan, what: string): Date => {
  const d = typeof v === 'string' ? new Date(v) : new Date(NaN);
  if (Number.isNaN(d.getTime())) {
    plan.notes.push(`${what}: missing or invalid timestamp, used 1970-01-01`);
    return new Date(0);
  }
  return d;
};
const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
const isTestPath = (p: string): boolean =>
  /(^|\/)(tests?|__tests__|spec)\//i.test(p) || /\.(test|spec)\.[jt]sx?$/.test(p) || /(^|\/)test_[^/]+\.py$/.test(p);

function splitRepo(repo: string, source: 'github' | 'fixture'): { source: 'github' | 'sample'; owner: string; name: string } {
  const i = repo.indexOf('/');
  if (source === 'github' && i > 0) return { source: 'github', owner: repo.slice(0, i), name: repo.slice(i + 1) };
  if (i > 0) return { source: 'sample', owner: repo.slice(0, i), name: repo.slice(i + 1) };
  return { source: source === 'github' ? 'github' : 'sample', owner: source === 'github' ? '-' : 'sample', name: repo };
}

const QUALITY_TO_REC: Record<string, 'estimated' | 'testing' | 'validated' | 'inconclusive' | 'failed'> = {
  proven: 'validated',
  testing: 'testing',
  unvalidated: 'estimated',
  atrisk: 'failed',
  inconclusive: 'inconclusive',
};

/**
 * The legacy gate passed a validation when its interval cleared a fixed threshold; it was not a non-inferiority test with a
 * minimum sample size (see docs/ENGINEERING_AUDIT.md). Under the v2 vocabulary 'validated' means the statistics support
 * non-inferiority, which the legacy data cannot claim. So by default a legacy pass is imported as 'inconclusive' (reason says why)
 * and `details.legacyPassed` keeps the original verdict. `--trust-legacy-validated` maps it to 'validated' instead.
 */
function mapDecision(v: ValidationReport, trust: boolean): 'validated' | 'inconclusive' | 'failed' {
  if (v.passed) return trust ? 'validated' : 'inconclusive';
  return 'failed';
}

/* ---------- planning (pure: reads files, touches no database) ---------- */

export async function planLegacyImport(options: ImportOptions): Promise<LegacyPlan> {
  const plan = EMPTY_PLAN();
  const redact = options.redact ?? redactSecrets;
  const dir = path.resolve(options.dataDir);

  // ---- users ----
  const usersDoc = await readJson(path.join(dir, 'users.json'), plan, true);
  const legacyUsers = new Map<string, Record<string, unknown>>();
  if (isRecord(usersDoc))
    for (const [k, v] of Object.entries(usersDoc)) if (isRecord(v)) legacyUsers.set(typeof v.id === 'string' ? v.id : k, v);
  const userIds = new Map<string, string>(); // legacy id -> uuid
  const seenEmails = new Set<string>();
  const seenGithub = new Set<string>();
  const ensureUser = (legacyId: string, synthetic: boolean): string => {
    const existing = userIds.get(legacyId);
    if (existing) return existing;
    const uid = id5('user', legacyId);
    userIds.set(legacyId, uid);
    const u = legacyUsers.get(legacyId);
    let email: string | null = typeof u?.email === 'string' && u.email.includes('@') ? u.email.trim().toLowerCase() : null;
    if (email && seenEmails.has(email)) {
      plan.notes.push(`user ${legacyId}: email already used by another legacy user, imported without email`);
      email = null;
    }
    if (email) seenEmails.add(email);
    // Identity: GitHub numeric id when the legacy id is "gh:<n>"; otherwise a synthetic, clearly-marked github_id for guests and
    // email-less accounts so the (email OR github_id) constraint holds without inventing an address.
    const gh = /^gh:(\d+)$/.exec(legacyId);
    let githubId: string | null = gh ? gh[1] : email ? null : `legacy:${legacyId}`;
    if (githubId && seenGithub.has(githubId)) githubId = `legacy:${legacyId}`;
    if (githubId) seenGithub.add(githubId);
    plan.users.push({
      id: uid,
      email,
      name: typeof u?.name === 'string' ? u.name : typeof u?.login === 'string' ? u.login : null,
      passwordHash: typeof u?.passwordHash === 'string' ? u.passwordHash : null,
      githubId,
      avatarUrl: typeof u?.avatarUrl === 'string' ? u.avatarUrl : null,
      createdAt: asDate(u?.createdAt, plan, `user ${legacyId}`),
    });
    if (synthetic) plan.notes.push(`user ${legacyId}: referenced by data but absent from users.json, created as a placeholder`);
    return uid;
  };
  for (const legacyId of legacyUsers.keys()) ensureUser(legacyId, false);
  if (legacyUsers.size > 0 && [...legacyUsers.values()].some(u => u.token))
    plan.notes.push('stored GitHub access tokens were NOT imported (the new schema keeps none)');

  // ---- analyses ----
  const analysisDir = path.join(dir, 'analyses');
  let files: string[] = [];
  try {
    files = (await readdir(analysisDir)).filter(f => f.endsWith('.json')).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') plan.skipped.push({ file: analysisDir, reason: `unreadable: ${String(err)}` });
  }

  const repoIds = new Map<string, string>(); // `${userId}|${source}|${owner}|${name}` -> uuid
  const ownersOfRepo = new Map<string, Set<string>>(); // legacy repo string -> user uuids
  const repoByUserAndLegacyName = new Map<string, string>(); // `${userUuid}|${legacy repo}` -> repository uuid

  for (const f of files) {
    const doc = await readJson(path.join(analysisDir, f), plan);
    if (!isRecord(doc) || typeof doc.id !== 'string' || typeof doc.ownerId !== 'string' || typeof doc.repo !== 'string') {
      if (doc !== undefined)
        plan.skipped.push({ file: path.join(analysisDir, f), reason: 'not a legacy analysis (missing id/ownerId/repo)' });
      continue;
    }
    const a = doc as unknown as Analysis;
    const userId = ensureUser(a.ownerId, !legacyUsers.has(a.ownerId));
    const ref = splitRepo(a.repo, a.source === 'fixture' ? 'fixture' : 'github');
    const repoKey = `${userId}|${ref.source}|${ref.owner}|${ref.name}`;
    let repositoryId = repoIds.get(repoKey);
    if (!repositoryId) {
      repositoryId = id5('repo', userId, ref.source, ref.owner, ref.name);
      repoIds.set(repoKey, repositoryId);
      plan.repositories.push({ id: repositoryId, userId, ...ref });
    }
    (ownersOfRepo.get(a.repo) ?? ownersOfRepo.set(a.repo, new Set()).get(a.repo)!).add(userId);
    repoByUserAndLegacyName.set(`${userId}|${a.repo}`, repositoryId);

    const aid = id5('analysis', a.id);
    const createdAt = asDate(a.createdAt, plan, `analysis ${a.id}`);
    const status = a.status === 'done' ? 'completed' : 'failed'; // legacy queued/running never finished (the old store marked them failed on restart)
    plan.analyses.push({
      id: aid,
      userId,
      repositoryId,
      branch: a.branch || 'main',
      commitSha: a.commit || null,
      status,
      stages: Array.isArray(a.stages) ? a.stages : [],
      errorMessage:
        status === 'failed'
          ? (a.error ?? (a.status === 'queued' || a.status === 'running' ? 'Imported from a legacy run that never finished.' : null))
          : null,
      overview: a.overview ?? null,
      flows: a.graph?.flows ?? null,
      warnings: a.warnings ?? null,
      llmUsage: a.llm ?? null,
      pricingSnapshot: a.pricingAsOf ? { asOf: a.pricingAsOf, source: 'legacy' } : null,
      changes: a.changes ?? null,
      createdAt,
    });

    // files, symbols
    const sources = await readJson(path.join(dir, 'sources', `${a.id}.json`), plan, true);
    const sourceMap = isRecord(sources) ? sources : {};
    const fileIds = new Map<string, string>();
    let stored = 0;
    const nodes: GraphNode[] = Array.isArray(a.graph?.nodes) ? a.graph!.nodes : [];
    for (const n of nodes) {
      const p = n.file || n.id;
      if (!p || fileIds.has(p)) continue;
      const fid = id5('file', a.id, p);
      fileIds.set(p, fid);
      plan.sourceFiles.push({
        id: fid,
        analysisId: aid,
        path: p,
        language: n.language ?? 'unknown',
        parser: n.parser ?? 'heuristic',
        loc: n.loc ?? 0,
        contentHash: n.hash ?? null,
        layer: n.layer ?? null,
        summary: n.summary ?? null,
        plain: n.plain ?? null,
        summarySource: n.summarySource ?? null,
        sideEffects: n.sideEffects ?? [],
        inCycle: n.inCycle ?? false,
        isTest: isTestPath(p), // not stored by the legacy format: derived from the path
        parseErrors: 0,
        skipped: null,
      });
      for (const fn of n.functions ?? []) {
        plan.codeSymbols.push({
          id: id5('symbol', a.id, p, fn.name, String(fn.lines?.[0] ?? 0)),
          fileId: fid,
          name: fn.name,
          kind: 'function',
          startLine: fn.lines?.[0] ?? 0,
          endLine: fn.lines?.[1] ?? 0,
          isAsync: fn.async ?? false,
          isExported: fn.exported ?? false,
          parent: null,
        });
      }
      const text = sourceMap[p];
      if (typeof text === 'string') {
        const size = Buffer.byteLength(text, 'utf8');
        if (size <= DEFAULT_SAVE_LIMITS.maxContentBytesPerFile && stored + size <= DEFAULT_SAVE_LIMITS.maxContentBytesPerAnalysis) {
          stored += size;
          plan.sourceContents.push({ fileId: fid, contentGz: gzipSync(Buffer.from(redact(text), 'utf8')), sizeBytes: size });
        }
      }
    }

    // edges (legacy edges only connect internal files; the import specifier was not recorded, so the target path stands in)
    let edgeNo = 0;
    for (const e of a.graph?.edges ?? []) {
      const from = fileIds.get(e.from);
      const to = fileIds.get(e.to);
      if (!from || !to) {
        plan.notes.push(`analysis ${a.id}: edge ${e.from} -> ${e.to} skipped (endpoint is not a node)`);
        continue;
      }
      plan.dependencyEdges.push({
        id: id5('edge', a.id, e.from, e.to, String(edgeNo++)),
        analysisId: aid,
        fromFileId: from,
        toFileId: to,
        specifier: e.to,
        kind: e.kind ?? 'import',
        certainty: e.certainty ?? 'resolved',
        externalPackage: null,
        typeOnly: e.typeOnly ?? false,
        line: e.line ?? 0,
      });
    }

    // findings
    const fingerprints = new Set<string>();
    const findingFingerprints = new Map<string, string>();
    const legacyFindings: Finding[] = a.findings ?? [];
    for (let i = 0; i < legacyFindings.length; i++) {
      const fd = legacyFindings[i];
      let fp = fd.id || sha1(`${fd.rule}|${fd.file}|${fd.lines?.[0]}|${fd.evidence?.[0] ?? ''}`);
      if (fingerprints.has(fp)) fp = `${fp}#${i}`;
      fingerprints.add(fp);
      findingFingerprints.set(fd.id, fp);
      plan.findings.push({
        id: id5('finding', a.id, fp),
        analysisId: aid,
        fileId: fileIds.get(fd.file) ?? null,
        filePath: fd.file,
        ruleId: fd.ruleId ?? `ARC-LEGACY-${fd.rule}`,
        ruleSlug: fd.rule ?? null,
        title: fd.title,
        severity: fd.severity,
        confidence: fd.confidence,
        kind: fd.kind ?? 'potential',
        category: fd.category,
        source: fd.source === 'llm' ? 'llm' : 'rule',
        startLine: fd.lines?.[0] ?? 0,
        endLine: fd.lines?.[1] ?? 0,
        evidence: fd.evidence ?? [],
        why: fd.why ?? '',
        remediation: fd.remediation ?? null,
        cwe: fd.cwe ?? null,
        fix: fd.fix ?? null,
        note: fd.note ?? null,
        fingerprint: fp,
      });
    }

    // prompts (legacy text was stored unredacted: mask secrets), call sites
    const promptByKey = new Map<string, string>();
    const addPrompt = (
      key: string,
      name: string,
      file: string,
      line: number,
      text: string,
      tokens: number,
      isStatic: boolean,
      source: string,
    ) => {
      if (promptByKey.has(key)) return promptByKey.get(key)!;
      const pid = id5('prompt', a.id, key);
      promptByKey.set(key, pid);
      plan.prompts.push({ id: pid, analysisId: aid, name, filePath: file, line, textRedacted: redact(text), tokens, isStatic, source });
      return pid;
    };
    for (const p of a.prompts ?? []) addPrompt(`legacy:${p.id}`, p.name, p.file, p.line, p.text, p.tokens, true, 'legacy');
    const siteIds = new Map<string, string>();
    for (const s of (a.callSites ?? []) as CallSite[]) {
      const sid = id5('callsite', a.id, s.id);
      siteIds.set(s.id, sid);
      const promptId = s.systemPrompt
        ? addPrompt(
            `site:${s.id}`,
            'system prompt',
            s.file,
            s.lines?.[0] ?? 0,
            s.systemPrompt.text,
            s.systemPrompt.tokens,
            s.systemPrompt.static,
            s.systemPrompt.source,
          )
        : null;
      plan.llmCallSites.push({
        id: sid,
        analysisId: aid,
        filePath: s.file,
        fn: s.fn,
        startLine: s.lines?.[0] ?? 0,
        endLine: s.lines?.[1] ?? 0,
        provider: s.provider,
        api: s.api,
        model: s.model,
        modelResolved: s.modelResolved,
        inLoop: s.inLoop,
        maxTokens: s.maxTokens,
        streaming: s.streaming,
        tools: s.tools,
        hasTimeout: s.hasTimeout,
        hasRetry: s.hasRetry,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        outputTokensSource: s.outputTokensSource,
        callsPerMonth: s.callsPerMonth,
        callsSource: s.callsSource,
        costBasis: s.callsSource === 'usage' ? 'measured' : 'estimated',
        monthlyCostUsd: s.monthlyCostUsd ?? null,
        flags: s.flags ?? [],
        quality: s.quality,
        promptId,
      });
    }

    // recommendations, validations -> experiments
    const recIds = new Map<string, string>();
    const recDecision = new Map<string, 'validated' | 'inconclusive' | 'failed'>();
    const validations = (a.validations ?? []) as ValidationReport[];
    for (const v of validations) recDecision.set(v.recId, mapDecision(v, options.trustLegacyValidated ?? false));
    for (const r of (a.recommendations ?? []) as Recommendation[]) {
      const callSiteId = siteIds.get(r.siteId);
      if (!callSiteId) {
        plan.notes.push(`analysis ${a.id}: recommendation ${r.id} skipped (call site ${r.siteId} not found)`);
        continue;
      }
      const rid = id5('rec', a.id, r.id);
      recIds.set(r.id, rid);
      const mapped = QUALITY_TO_REC[r.status] ?? 'estimated';
      const fromValidation = recDecision.get(r.id);
      plan.recommendations.push({
        id: rid,
        analysisId: aid,
        callSiteId,
        kind: r.kind,
        title: r.title,
        detail: r.detail ?? '',
        savingLow: r.saving?.low ?? null,
        savingHigh: r.saving?.high ?? null,
        assumptions: null,
        qualityRisk: r.qualityRisk,
        confidence: null,
        status: mapped === 'validated' && fromValidation !== 'validated' ? 'inconclusive' : mapped,
        change: r.change ?? null,
        candidate: r.candidate ?? null,
        replayable: r.replayable ?? false,
      });
    }
    for (const v of validations) {
      const recommendationId = recIds.get(v.recId);
      if (!recommendationId) {
        plan.notes.push(`analysis ${a.id}: validation ${v.id} skipped (recommendation ${v.recId} not imported)`);
        continue;
      }
      const decision = mapDecision(v, options.trustLegacyValidated ?? false);
      plan.evaluationExperiments.push({
        id: id5('validation', a.id, v.id),
        recommendationId,
        userId,
        status: 'completed',
        inputsSource: v.inputsSource,
        nSubmitted: v.n,
        config: { legacy: true, scoring: v.scoring },
        decision,
        reason:
          decision === 'failed'
            ? 'Imported from the legacy gate, which did not pass this validation.'
            : decision === 'validated'
              ? 'Imported from the legacy gate (passed). Imported with --trust-legacy-validated; the legacy gate was not a non-inferiority test.'
              : 'Imported from the legacy gate (passed a fixed threshold). The legacy gate was not a non-inferiority test with a minimum sample size, so this is not claimed as validated: re-run the evaluation.',
        method: 'legacy-bootstrap-threshold',
        nUsable: Math.max(0, v.n - (v.errors ?? 0)),
        meanDiff: v.meanDiff,
        ciLow: v.ci?.[0] ?? null,
        ciHigh: v.ci?.[1] ?? null,
        deltaMargin: v.delta,
        cost: { baselinePerCall: v.baseline?.costPerCall, candidatePerCall: v.candidate?.costPerCall },
        // Scores only: legacy example inputs and outputs are dropped (they were stored unredacted).
        details: {
          legacyId: v.id,
          legacyPassed: v.passed,
          monthlySaving: v.monthlySaving,
          examples: (v.examples ?? []).map(e => ({ score: e.score })),
        },
        createdAt: asDate(v.createdAt, plan, `validation ${v.id}`),
        finishedAt: asDate(v.createdAt, plan, `validation ${v.id}`),
      });
    }
    const imported = new Set(validations.map(v => v.id));
    for (const l of a.ledger ?? [])
      if (!imported.has(l.validationId)) plan.notes.push(`analysis ${a.id}: ledger entry ${l.id} has no matching validation`);

    for (const u of a.usageImports ?? []) {
      plan.usageImports.push({
        id: id5('usage', a.id, u.name, u.importedAt),
        analysisId: aid,
        name: u.name,
        format: u.format,
        rows: u.rows,
        importedAt: asDate(u.importedAt, plan, `usage import ${u.name}`),
      });
    }

    // per-analysis triage (owner-specific in the legacy blob)
    for (const [legacyFindingId, status] of Object.entries(a.feedback ?? {})) {
      if (!isFeedback(status)) continue;
      pushFeedback(plan, userId, repositoryId, findingFingerprints.get(legacyFindingId) ?? legacyFindingId, status);
    }
  }

  // ---- feedback.json (per repository string, not per user) ----
  const feedbackDoc = await readJson(path.join(dir, 'feedback.json'), plan, true);
  if (isRecord(feedbackDoc)) {
    for (const [repo, entries] of Object.entries(feedbackDoc)) {
      if (!isRecord(entries)) continue;
      const owners = [...(ownersOfRepo.get(repo) ?? [])];
      if (owners.length !== 1) {
        plan.notes.push(
          `feedback.json: repository "${repo}" has ${owners.length} owners in the data, so its triage cannot be attributed to one user; skipped`,
        );
        continue;
      }
      for (const [fp, status] of Object.entries(entries))
        if (isFeedback(status)) pushFeedback(plan, owners[0], repoByUserAndLegacyName.get(`${owners[0]}|${repo}`)!, fp, status);
    }
  }

  // ---- settings.json ----
  const settingsDoc = await readJson(path.join(dir, 'settings.json'), plan, true);
  if (isRecord(settingsDoc)) {
    for (const [legacyId, s] of Object.entries(settingsDoc)) {
      if (!isRecord(s)) continue;
      const st = s as unknown as Settings;
      const userId = ensureUser(legacyId, !legacyUsers.has(legacyId));
      if (typeof st.fxRate !== 'number' || typeof st.defaultDelta !== 'number' || (st.currency !== 'INR' && st.currency !== 'USD')) {
        plan.notes.push(`settings for ${legacyId} are malformed, skipped`);
        continue;
      }
      plan.userSettings.push({
        userId,
        currency: st.currency,
        fxRate: st.fxRate,
        fxAsOf: String(st.fxAsOf).slice(0, 10),
        defaultDelta: st.defaultDelta,
      });
    }
  }

  // ---- keys.json (per repository string; the new schema is per user) ----
  const keysDoc = await readJson(path.join(dir, 'keys.json'), plan, true);
  if (isRecord(keysDoc)) {
    for (const [repo, providers] of Object.entries(keysDoc)) {
      if (!isRecord(providers)) continue;
      const owners = [...(ownersOfRepo.get(repo) ?? [])];
      if (owners.length !== 1) {
        // Copying a sealed key to a user who did not save it would hand them someone else's credential.
        plan.notes.push(
          `keys.json: repository "${repo}" has ${owners.length} owners in the data, so its key cannot be attributed to one user; skipped`,
        );
        continue;
      }
      for (const provider of ['openai', 'anthropic'] as const) {
        const sealed = providers[provider];
        if (!isRecord(sealed)) continue;
        if (plan.providerKeys.some(k => k.userId === owners[0] && k.provider === provider)) continue;
        plan.providerKeys.push({
          id: id5('key', owners[0], provider),
          userId: owners[0],
          provider,
          sealed,
          last4: '----', // the last 4 characters are only known by decrypting; the importer never decrypts
          createdAt: new Date(0),
        });
      }
    }
  }
  return plan;
}

const isFeedback = (s: unknown): s is 'accepted' | 'false_positive' | 'fixed' =>
  s === 'accepted' || s === 'false_positive' || s === 'fixed';
function pushFeedback(
  plan: LegacyPlan,
  userId: string,
  repositoryId: string,
  fingerprint: string,
  status: 'accepted' | 'false_positive' | 'fixed',
): void {
  if (plan.findingFeedback.some(f => f.userId === userId && f.repositoryId === repositoryId && f.fingerprint === fingerprint)) return;
  plan.findingFeedback.push({ userId, repositoryId, fingerprint, status });
}

/* ---------- applying ---------- */

async function insertAll<T extends PgTable>(tx: Db, table: T, rows: Ins<T>[], columns: number, key: PgColumn): Promise<TableCount> {
  let inserted = 0;
  for (const chunk of chunkRows(rows, columns)) {
    const res = await tx.insert(table).values(chunk).onConflictDoNothing().returning({ k: key });
    inserted += res.length;
  }
  return { planned: rows.length, inserted, alreadyPresent: rows.length - inserted };
}

export async function applyLegacyPlan(db: Db, plan: LegacyPlan): Promise<Record<string, TableCount>> {
  return db.transaction(async tx => {
    const d = tx as unknown as Db;
    const out: Record<string, TableCount> = {};
    out.users = await insertAll(d, t.users, plan.users, 7, t.users.id);
    out.repositories = await insertAll(d, t.repositories, plan.repositories, 5, t.repositories.id);
    out.analyses = await insertAll(d, t.analyses, plan.analyses, 24, t.analyses.id);
    out.source_files = await insertAll(d, t.sourceFiles, plan.sourceFiles, 16, t.sourceFiles.id);
    out.source_contents = await insertAll(d, t.sourceContents, plan.sourceContents, 3, t.sourceContents.fileId);
    out.code_symbols = await insertAll(d, t.codeSymbols, plan.codeSymbols, 9, t.codeSymbols.id);
    out.dependency_edges = await insertAll(d, t.dependencyEdges, plan.dependencyEdges, 10, t.dependencyEdges.id);
    out.findings = await insertAll(d, t.findings, plan.findings, 20, t.findings.id);
    out.prompts = await insertAll(d, t.prompts, plan.prompts, 9, t.prompts.id);
    out.llm_call_sites = await insertAll(d, t.llmCallSites, plan.llmCallSites, 25, t.llmCallSites.id);
    out.recommendations = await insertAll(d, t.recommendations, plan.recommendations, 15, t.recommendations.id);
    out.evaluation_experiments = await insertAll(d, t.evaluationExperiments, plan.evaluationExperiments, 25, t.evaluationExperiments.id);
    out.finding_feedback = await insertAll(d, t.findingFeedback, plan.findingFeedback, 5, t.findingFeedback.fingerprint);
    out.user_settings = await insertAll(d, t.userSettings, plan.userSettings, 5, t.userSettings.userId);
    out.provider_keys = await insertAll(d, t.providerKeys, plan.providerKeys, 6, t.providerKeys.id);
    out.usage_imports = await insertAll(d, t.usageImports, plan.usageImports, 6, t.usageImports.id);
    return out;
  });
}

const PLAN_TABLES: [string, keyof LegacyPlan][] = [
  ['users', 'users'],
  ['repositories', 'repositories'],
  ['analyses', 'analyses'],
  ['source_files', 'sourceFiles'],
  ['source_contents', 'sourceContents'],
  ['code_symbols', 'codeSymbols'],
  ['dependency_edges', 'dependencyEdges'],
  ['findings', 'findings'],
  ['prompts', 'prompts'],
  ['llm_call_sites', 'llmCallSites'],
  ['recommendations', 'recommendations'],
  ['evaluation_experiments', 'evaluationExperiments'],
  ['finding_feedback', 'findingFeedback'],
  ['user_settings', 'userSettings'],
  ['provider_keys', 'providerKeys'],
  ['usage_imports', 'usageImports'],
];

/** Plans, then (unless dryRun) applies. A dry run never touches `handle`. */
export async function runLegacyImport(options: ImportOptions, handle?: DatabaseHandle): Promise<ImportReport> {
  const plan = await planLegacyImport(options);
  if (options.dryRun || !handle) {
    const tables: Record<string, TableCount> = {};
    for (const [name, key] of PLAN_TABLES) tables[name] = { planned: (plan[key] as unknown[]).length, inserted: 0, alreadyPresent: 0 };
    return { dryRun: true, tables, skipped: plan.skipped, notes: plan.notes };
  }
  const tables = await applyLegacyPlan(handle.db, plan);
  return { dryRun: false, tables, skipped: plan.skipped, notes: plan.notes };
}

export function formatReport(r: ImportReport): string {
  const lines = [
    r.dryRun ? 'DRY RUN: nothing was written.' : 'Import finished.',
    '',
    'table'.padEnd(26) + 'planned'.padStart(9) + 'inserted'.padStart(10) + 'existing'.padStart(10),
  ];
  for (const [name, c] of Object.entries(r.tables))
    lines.push(name.padEnd(26) + String(c.planned).padStart(9) + String(c.inserted).padStart(10) + String(c.alreadyPresent).padStart(10));
  if (r.skipped.length) lines.push('', `Skipped files (${r.skipped.length}):`, ...r.skipped.map(s => `  ${s.file}: ${s.reason}`));
  if (r.notes.length)
    lines.push(
      '',
      `Notes (${r.notes.length}):`,
      ...r.notes.slice(0, 50).map(n => `  ${n}`),
      ...(r.notes.length > 50 ? [`  ... ${r.notes.length - 50} more`] : []),
    );
  return lines.join('\n');
}

/* ---------- CLI ---------- */

export function parseArgs(argv: string[]): { dryRun: boolean; dataDir: string; trustLegacyValidated: boolean } {
  let dryRun = false;
  let trust = false;
  let dataDir = process.env.ARCWISE_DATA_DIR ?? '.data';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--trust-legacy-validated') trust = true;
    else if (argv[i] === '--data-dir' && argv[i + 1]) dataDir = argv[++i];
    else if (argv[i].startsWith('--data-dir=')) dataDir = argv[i].slice('--data-dir='.length);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return { dryRun, dataDir, trustLegacyValidated: trust };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const options: ImportOptions = { dataDir: args.dataDir, dryRun: args.dryRun, trustLegacyValidated: args.trustLegacyValidated };
  if (args.dryRun) {
    console.log(formatReport(await runLegacyImport(options)));
    return;
  }
  const url = process.env.DIRECT_URL?.trim() || process.env.DATABASE_URL?.trim() || undefined;
  const handle = await createDatabase({ databaseUrl: url, poolMax: 1, logger: { error: (o, m) => console.error(m, o) } });
  try {
    await runMigrations(handle);
    console.log(formatReport(await runLegacyImport(options, handle)));
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('Legacy import failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
