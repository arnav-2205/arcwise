/**
 * Analyses: create (idempotent), read, keyset-paginated history, delete, and the single-transaction bulk result writer.
 * Every method takes the owner's userId and applies it inside the SQL (never fetch-then-check).
 */
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../client';
import { invalidCursor, notFound } from '../errors';
import {
  analyses,
  codeSymbols,
  dependencyEdges,
  findings,
  llmCallSites,
  prompts,
  recommendations,
  repositories,
  sourceContents,
  sourceFiles,
} from '../schema';
import type {
  AnalysisDetail,
  AnalysisRecord,
  AnalysisResultsInput,
  CreateAnalysisInput,
  ListAnalysesOptions,
  Page,
  RepositoryRecord,
  RepositoryRef,
  SaveLimits,
  SaveStats,
} from '../types';
import { chunkRows, type Clock } from '../util';

const gzip = promisify(gzipCb);

export const DEFAULT_SAVE_LIMITS: SaveLimits = { maxContentBytesPerFile: 256 * 1024, maxContentBytesPerAnalysis: 20 * 1024 * 1024 };
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

const recordColumns = {
  id: analyses.id,
  userId: analyses.userId,
  repositoryId: analyses.repositoryId,
  branch: analyses.branch,
  commitSha: analyses.commitSha,
  status: analyses.status,
  attempts: analyses.attempts,
  seq: analyses.seq,
  stages: analyses.stages,
  cancelRequested: analyses.cancelRequested,
  errorCode: analyses.errorCode,
  errorMessage: analyses.errorMessage,
  idempotencyKey: analyses.idempotencyKey,
  createdAt: analyses.createdAt,
  startedAt: analyses.startedAt,
  finishedAt: analyses.finishedAt,
  source: repositories.source,
  owner: repositories.owner,
  name: repositories.name,
};
type RecordRow = Pick<typeof analyses.$inferSelect, Exclude<keyof typeof recordColumns, 'source' | 'owner' | 'name'>> &
  Pick<typeof repositories.$inferSelect, 'source' | 'owner' | 'name'>;

function toRecord(r: RecordRow): AnalysisRecord {
  return {
    id: r.id,
    userId: r.userId,
    repositoryId: r.repositoryId,
    repository: { source: r.source, owner: r.owner, name: r.name },
    branch: r.branch,
    commitSha: r.commitSha,
    status: r.status,
    attempts: r.attempts,
    seq: r.seq,
    stages: r.stages,
    cancelRequested: r.cancelRequested,
    errorCode: r.errorCode,
    errorMessage: r.errorMessage,
    idempotencyKey: r.idempotencyKey,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

export const encodeCursor = (createdAt: Date, id: string): string =>
  Buffer.from(JSON.stringify({ t: createdAt.toISOString(), i: id })).toString('base64url');

export function decodeCursor(cursor: string): { t: string; i: string } {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (v && typeof v === 'object') {
      const { t, i } = v as { t?: unknown; i?: unknown };
      if (typeof t === 'string' && typeof i === 'string' && !Number.isNaN(Date.parse(t)) && /^[0-9a-f-]{36}$/i.test(i)) return { t, i };
    }
  } catch {
    // fall through: malformed base64/JSON is reported as an invalid cursor below
  }
  throw invalidCursor();
}

export interface AnalysesRepository {
  upsertRepository(userId: string, ref: RepositoryRef): Promise<RepositoryRecord>;
  getRepository(userId: string, repositoryId: string): Promise<RepositoryRecord | null>;
  create(input: CreateAnalysisInput): Promise<{ analysis: AnalysisRecord; created: boolean }>;
  getForUser(userId: string, analysisId: string): Promise<AnalysisDetail | null>;
  listForUser(userId: string, options?: ListAnalysesOptions): Promise<Page<AnalysisRecord>>;
  /** Most recent completed analysis of the same repository and branch created before `before` (change detection). */
  previousCompleted(userId: string, repositoryId: string, branch: string, before: Date): Promise<AnalysisRecord | null>;
  /** Returns true when a row owned by `userId` was deleted (all children cascade). */
  deleteForUser(userId: string, analysisId: string): Promise<boolean>;
  saveAnalysisResults(analysisId: string, userId: string, results: AnalysisResultsInput): Promise<SaveStats>;
}

export function createAnalysesRepository(db: Db, clock: Clock = () => new Date(), limits: Partial<SaveLimits> = {}): AnalysesRepository {
  const caps: SaveLimits = { ...DEFAULT_SAVE_LIMITS, ...limits };

  const selectRecords = () => db.select(recordColumns).from(analyses).innerJoin(repositories, eq(repositories.id, analyses.repositoryId));

  async function upsertRepositoryOn(executor: Db, userId: string, ref: RepositoryRef): Promise<RepositoryRecord> {
    // The no-op update makes RETURNING yield the existing row on conflict, in one statement.
    const [row] = await executor
      .insert(repositories)
      .values({ userId, source: ref.source, owner: ref.owner, name: ref.name })
      .onConflictDoUpdate({
        target: [repositories.userId, repositories.source, repositories.owner, repositories.name],
        set: { name: ref.name },
      })
      .returning();
    return { id: row.id, userId: row.userId, source: row.source, owner: row.owner, name: row.name };
  }

  return {
    upsertRepository: (userId, ref) => upsertRepositoryOn(db, userId, ref),

    async getRepository(userId, repositoryId) {
      const [row] = await db
        .select()
        .from(repositories)
        .where(and(eq(repositories.id, repositoryId), eq(repositories.userId, userId)))
        .limit(1);
      return row ? { id: row.id, userId: row.userId, source: row.source, owner: row.owner, name: row.name } : null;
    },

    async create(input) {
      const key = input.idempotencyKey ?? null;
      return db.transaction(async tx => {
        const repo = await upsertRepositoryOn(tx as unknown as Db, input.userId, input.repository);
        const inserted = await tx
          .insert(analyses)
          .values({
            userId: input.userId,
            repositoryId: repo.id,
            branch: input.branch,
            commitSha: input.commitSha ?? null,
            idempotencyKey: key,
            stages: input.stages ?? [],
            createdAt: input.createdAt ?? clock(),
          })
          .onConflictDoNothing({
            target: [analyses.userId, analyses.idempotencyKey],
            where: sql`${analyses.idempotencyKey} IS NOT NULL`,
          })
          .returning({ id: analyses.id });
        let id = inserted[0]?.id;
        const created = id !== undefined;
        if (!id) {
          const [existing] = await tx
            .select({ id: analyses.id })
            .from(analyses)
            .where(and(eq(analyses.userId, input.userId), eq(analyses.idempotencyKey, key ?? '')))
            .limit(1);
          if (!existing) throw new Error('analysis insert conflicted but no existing row was found');
          id = existing.id;
        }
        const [row] = await tx
          .select(recordColumns)
          .from(analyses)
          .innerJoin(repositories, eq(repositories.id, analyses.repositoryId))
          .where(eq(analyses.id, id));
        return { analysis: toRecord(row), created };
      });
    },

    async getForUser(userId, analysisId) {
      const [row] = await db
        .select({
          ...recordColumns,
          overview: analyses.overview,
          graphMetrics: analyses.graphMetrics,
          flows: analyses.flows,
          warnings: analyses.warnings,
          llmUsage: analyses.llmUsage,
          pricingSnapshot: analyses.pricingSnapshot,
          changes: analyses.changes,
        })
        .from(analyses)
        .innerJoin(repositories, eq(repositories.id, analyses.repositoryId))
        .where(and(eq(analyses.id, analysisId), eq(analyses.userId, userId)))
        .limit(1);
      if (!row) return null;
      return {
        ...toRecord(row),
        overview: row.overview,
        graphMetrics: row.graphMetrics,
        flows: row.flows,
        warnings: row.warnings,
        llmUsage: row.llmUsage,
        pricingSnapshot: row.pricingSnapshot,
        changes: row.changes,
      };
    },

    async listForUser(userId, options = {}) {
      const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(options.limit ?? DEFAULT_PAGE_SIZE)));
      const conds: SQL[] = [eq(analyses.userId, userId)];
      if (options.status) conds.push(eq(analyses.status, options.status));
      if (options.repositoryId) conds.push(eq(analyses.repositoryId, options.repositoryId));
      if (options.cursor) {
        const c = decodeCursor(options.cursor);
        // Row-value comparison matches the (created_at DESC, id DESC) index exactly: no duplicates or skips on equal timestamps.
        conds.push(sql`(${analyses.createdAt}, ${analyses.id}) < (${c.t}::timestamptz, ${c.i}::uuid)`);
      }
      const rows = await selectRecords()
        .where(and(...conds))
        .orderBy(sql`${analyses.createdAt} DESC`, sql`${analyses.id} DESC`)
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map(toRecord), nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null };
    },

    async previousCompleted(userId, repositoryId, branch, before) {
      const [row] = await selectRecords()
        .where(
          and(
            eq(analyses.userId, userId),
            eq(analyses.repositoryId, repositoryId),
            eq(analyses.branch, branch),
            eq(analyses.status, 'completed'),
            sql`${analyses.createdAt} < ${before.toISOString()}::timestamptz`,
          ),
        )
        .orderBy(sql`${analyses.createdAt} DESC`, sql`${analyses.id} DESC`)
        .limit(1);
      return row ? toRecord(row) : null;
    },

    async deleteForUser(userId, analysisId) {
      const rows = await db
        .delete(analyses)
        .where(and(eq(analyses.id, analysisId), eq(analyses.userId, userId)))
        .returning({ id: analyses.id });
      return rows.length > 0;
    },

    async saveAnalysisResults(analysisId, userId, r) {
      // Compress outside the transaction: CPU work must not hold a connection (and a PgBouncer slot) open.
      const contents = new Map<string, { gz: Buffer; size: number }>();
      let total = 0;
      let skipped = 0;
      for (const f of r.files) {
        if (f.content == null) continue;
        const size = Buffer.byteLength(f.content, 'utf8');
        if (size > caps.maxContentBytesPerFile || total + size > caps.maxContentBytesPerAnalysis) {
          skipped++;
          continue;
        }
        total += size;
        contents.set(f.path, { gz: await gzip(Buffer.from(f.content, 'utf8')), size });
      }

      return db.transaction(async tx => {
        const updated = await tx
          .update(analyses)
          .set({
            commitSha: r.commitSha ?? undefined,
            overview: r.overview ?? null,
            graphMetrics: r.graphMetrics ?? null,
            flows: r.flows ?? null,
            warnings: r.warnings ?? null,
            llmUsage: r.llmUsage ?? null,
            pricingSnapshot: r.pricingSnapshot ?? null,
            changes: r.changes ?? null,
          })
          .where(and(eq(analyses.id, analysisId), eq(analyses.userId, userId)))
          .returning({ id: analyses.id });
        if (updated.length === 0) throw notFound('Analysis');

        // Re-saving (a retried job) replaces the previous attempt's rows. Call sites cascade to recommendations.
        await tx.delete(findings).where(eq(findings.analysisId, analysisId));
        await tx.delete(llmCallSites).where(eq(llmCallSites.analysisId, analysisId));
        await tx.delete(prompts).where(eq(prompts.analysisId, analysisId));
        await tx.delete(dependencyEdges).where(eq(dependencyEdges.analysisId, analysisId));
        await tx.delete(sourceFiles).where(eq(sourceFiles.analysisId, analysisId));

        const fileIds = new Map<string, string>();
        for (const f of r.files) fileIds.set(f.path, randomUUID());
        if (fileIds.size !== r.files.length) throw new Error('duplicate file path in analysis results');
        const fileId = (p: string, what: string): string => {
          const v = fileIds.get(p);
          if (!v) throw new Error(`${what} references unknown file "${p}"`);
          return v;
        };

        for (const chunk of chunkRows(r.files, 16)) {
          await tx.insert(sourceFiles).values(
            chunk.map(f => ({
              id: fileIds.get(f.path)!,
              analysisId,
              path: f.path,
              language: f.language,
              parser: f.parser,
              loc: f.loc,
              contentHash: f.contentHash ?? null,
              layer: f.layer ?? null,
              summary: f.summary ?? null,
              plain: f.plain ?? null,
              summarySource: f.summarySource ?? null,
              sideEffects: f.sideEffects ?? [],
              inCycle: f.inCycle ?? false,
              isTest: f.isTest ?? false,
              parseErrors: f.parseErrors ?? 0,
              skipped: f.skipped ?? null,
            })),
          );
        }

        const contentRows = [...contents].map(([p, c]) => ({ fileId: fileIds.get(p)!, contentGz: c.gz, sizeBytes: c.size }));
        for (const chunk of chunkRows(contentRows, 3)) await tx.insert(sourceContents).values(chunk);

        const symbolRows = r.files.flatMap(f =>
          (f.symbols ?? []).map(s => ({
            fileId: fileIds.get(f.path)!,
            name: s.name,
            kind: s.kind,
            startLine: s.startLine,
            endLine: s.endLine,
            isAsync: s.async ?? false,
            isExported: s.exported ?? false,
            parent: s.parent ?? null,
          })),
        );
        for (const chunk of chunkRows(symbolRows, 8)) await tx.insert(codeSymbols).values(chunk);

        const edgeRows = r.edges.map(e => ({
          analysisId,
          fromFileId: fileId(e.fromPath, 'edge'),
          toFileId: e.toPath === null ? null : fileId(e.toPath, 'edge'),
          specifier: e.specifier,
          kind: e.kind,
          certainty: e.certainty,
          externalPackage: e.externalPackage ?? null,
          typeOnly: e.typeOnly ?? false,
          line: e.line ?? 0,
        }));
        for (const chunk of chunkRows(edgeRows, 9)) await tx.insert(dependencyEdges).values(chunk);

        const promptIds = new Map<string, string>();
        for (const p of r.prompts) promptIds.set(p.key, randomUUID());
        const promptRows = r.prompts.map(p => ({
          id: promptIds.get(p.key)!,
          analysisId,
          name: p.name,
          filePath: p.filePath,
          line: p.line ?? 0,
          textRedacted: p.textRedacted,
          tokens: p.tokens ?? 0,
          isStatic: p.static ?? true,
          source: p.source ?? '',
        }));
        for (const chunk of chunkRows(promptRows, 9)) await tx.insert(prompts).values(chunk);

        const callSiteIds: Record<string, string> = {};
        for (const c of r.callSites) callSiteIds[c.key] = randomUUID();
        const callSiteRows = r.callSites.map(c => {
          if (c.promptKey != null && !promptIds.has(c.promptKey))
            throw new Error(`call site "${c.key}" references unknown prompt "${c.promptKey}"`);
          return {
            id: callSiteIds[c.key],
            analysisId,
            filePath: c.filePath,
            fn: c.fn,
            startLine: c.startLine,
            endLine: c.endLine,
            provider: c.provider,
            api: c.api,
            model: c.model,
            modelResolved: c.modelResolved,
            inLoop: c.inLoop ?? false,
            maxTokens: c.maxTokens ?? null,
            streaming: c.streaming ?? false,
            tools: c.tools ?? false,
            hasTimeout: c.hasTimeout ?? false,
            hasRetry: c.hasRetry ?? false,
            inputTokens: c.inputTokens ?? 0,
            outputTokens: c.outputTokens ?? 0,
            outputTokensSource: c.outputTokensSource,
            callsPerMonth: c.callsPerMonth ?? 0,
            callsSource: c.callsSource,
            costBasis: c.costBasis ?? ('estimated' as const),
            monthlyCostUsd: c.monthlyCostUsd ?? null,
            flags: c.flags ?? [],
            quality: c.quality,
            promptId: c.promptKey != null ? promptIds.get(c.promptKey)! : null,
          };
        });
        for (const chunk of chunkRows(callSiteRows, 25)) await tx.insert(llmCallSites).values(chunk);

        const findingRows = r.findings.map(f => ({
          analysisId,
          fileId: fileIds.get(f.filePath) ?? null,
          filePath: f.filePath,
          ruleId: f.ruleId,
          ruleSlug: f.ruleSlug ?? null,
          title: f.title,
          severity: f.severity,
          confidence: f.confidence,
          kind: f.kind ?? ('potential' as const),
          category: f.category,
          source: f.source ?? ('rule' as const),
          startLine: f.startLine,
          endLine: f.endLine,
          evidence: f.evidence ?? [],
          why: f.why ?? '',
          remediation: f.remediation ?? null,
          cwe: f.cwe ?? null,
          fix: f.fix ?? null,
          note: f.note ?? null,
          fingerprint: f.fingerprint,
        }));
        for (const chunk of chunkRows(findingRows, 20)) await tx.insert(findings).values(chunk);

        const recommendationIds = r.recommendations.map(() => randomUUID());
        const recRows = r.recommendations.map((rec, i) => {
          const callSiteId = callSiteIds[rec.callSiteKey];
          if (!callSiteId) throw new Error(`recommendation "${rec.title}" references unknown call site "${rec.callSiteKey}"`);
          return {
            id: recommendationIds[i],
            analysisId,
            callSiteId,
            kind: rec.kind,
            title: rec.title,
            detail: rec.detail ?? '',
            savingLow: rec.savingLow ?? null,
            savingHigh: rec.savingHigh ?? null,
            assumptions: rec.assumptions ?? null,
            qualityRisk: rec.qualityRisk,
            confidence: rec.confidence ?? null,
            status: rec.status ?? ('estimated' as const),
            change: rec.change ?? null,
            candidate: rec.candidate ?? null,
            replayable: rec.replayable ?? false,
          };
        });
        for (const chunk of chunkRows(recRows, 15)) await tx.insert(recommendations).values(chunk);

        return {
          files: r.files.length,
          symbols: symbolRows.length,
          edges: edgeRows.length,
          findings: findingRows.length,
          prompts: promptRows.length,
          callSites: callSiteRows.length,
          recommendations: recRows.length,
          contentStored: contentRows.length,
          contentSkipped: skipped,
          callSiteIds,
          recommendationIds,
        };
      });
    },
  };
}
