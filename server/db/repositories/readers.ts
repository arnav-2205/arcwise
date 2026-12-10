/**
 * Read models over the normalised analysis tables. Ownership is enforced in every query by joining `analyses`
 * and filtering on `analyses.user_id`: a foreign analysis id yields null / an empty page, never an error that confirms it exists.
 */
import { promisify } from 'node:util';
import { gunzip as gunzipCb } from 'node:zlib';
import { and, asc, desc, eq, ilike, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../client';
import { invalidCursor } from '../errors';
import {
  analyses,
  codeSymbols,
  dependencyEdges,
  findingFeedback,
  findings,
  llmCallSites,
  prompts,
  recommendations,
  sourceContents,
  sourceFiles,
} from '../schema';
import type { FeedbackState, Page } from '../types';
import { MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from './analyses';

const gunzip = promisify(gunzipCb);

const clampLimit = (n: number | undefined, def = DEFAULT_PAGE_SIZE): number => Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(n ?? def)));
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, c => `\\${c}`);
const owned = (userId: string, analysisId: string): SQL => sql`${analyses.id} = ${analysisId} AND ${analyses.userId} = ${userId}`;

function decodeStringCursor(cursor: string): string {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (v && typeof v === 'object' && typeof (v as { a?: unknown }).a === 'string') return (v as { a: string }).a;
  } catch {
    // malformed cursor: reported below
  }
  throw invalidCursor();
}
const encodeStringCursor = (a: string): string => Buffer.from(JSON.stringify({ a })).toString('base64url');

export interface FileRecord {
  id: string;
  path: string;
  language: string;
  parser: string;
  loc: number;
  contentHash: string | null;
  layer: string | null;
  summary: string | null;
  plain: string | null;
  summarySource: string | null;
  sideEffects: string[];
  inCycle: boolean;
  isTest: boolean;
  parseErrors: number;
  skipped: string | null;
}
export interface SymbolRecord {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  isAsync: boolean;
  isExported: boolean;
  parent: string | null;
}
export interface FileDetail extends FileRecord {
  symbols: SymbolRecord[];
  /** Decompressed redacted source, or null when it was not stored (over a cap, binary, skipped). */
  content: string | null;
}
export interface FileFilters {
  limit?: number;
  cursor?: string | null;
  layer?: string;
  language?: string;
  /** Case-insensitive substring of the path. */
  pathContains?: string;
  inCycle?: boolean;
  isTest?: boolean;
}

export interface EdgeRecord {
  id: string;
  from: string;
  to: string | null;
  specifier: string;
  kind: string;
  certainty: string;
  externalPackage: string | null;
  typeOnly: boolean;
  line: number;
}
export interface EdgeFilters {
  limit?: number;
  cursor?: string | null;
  fromPath?: string;
  toPath?: string;
  certainty?: string;
  /** true: only external-package edges; false: only internal/unresolved edges. */
  external?: boolean;
  externalPackage?: string;
}

export interface FindingRecord {
  id: string;
  filePath: string;
  ruleId: string;
  ruleSlug: string | null;
  title: string;
  severity: string;
  confidence: string;
  kind: 'confirmed' | 'potential';
  category: string;
  source: 'rule' | 'llm';
  startLine: number;
  endLine: number;
  evidence: string[];
  why: string;
  remediation: string | null;
  cwe: string | null;
  fix: unknown;
  note: string | null;
  fingerprint: string;
  /** The user's triage for this fingerprint on this repository, if any. */
  feedback: FeedbackState | null;
}
export interface FindingFilters {
  limit?: number;
  offset?: number;
  severity?: string;
  kind?: 'confirmed' | 'potential';
  category?: string;
  filePath?: string;
  ruleId?: string;
}

export type CallSiteRecord = typeof llmCallSites.$inferSelect;
export type PromptRecord = typeof prompts.$inferSelect;
export type RecommendationRecord = typeof recommendations.$inferSelect;

export interface GraphSummary {
  fileCount: number;
  loc: number;
  filesInCycles: number;
  byLayer: { layer: string; files: number }[];
  byLanguage: { language: string; files: number }[];
  edges: { total: number; internal: number; external: number; byCertainty: { certainty: string; count: number }[] };
  topExternalPackages: { name: string; imports: number }[];
  topFanIn: { path: string; count: number }[];
  topFanOut: { path: string; count: number }[];
}

export interface AnalysisReaders {
  listFiles(userId: string, analysisId: string, filters?: FileFilters): Promise<Page<FileRecord>>;
  getFile(userId: string, analysisId: string, path: string): Promise<FileDetail | null>;
  listEdges(userId: string, analysisId: string, filters?: EdgeFilters): Promise<Page<EdgeRecord>>;
  listFindings(userId: string, analysisId: string, filters?: FindingFilters): Promise<{ items: FindingRecord[]; total: number }>;
  listCallSites(userId: string, analysisId: string): Promise<CallSiteRecord[]>;
  listPrompts(userId: string, analysisId: string): Promise<PromptRecord[]>;
  listRecommendations(userId: string, analysisId: string): Promise<RecommendationRecord[]>;
  getRecommendation(userId: string, recommendationId: string): Promise<RecommendationRecord | null>;
  graphSummary(userId: string, analysisId: string): Promise<GraphSummary | null>;
}

const SEVERITY_RANK = sql`CASE ${findings.severity} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;

export function createAnalysisReaders(db: Db): AnalysisReaders {
  const fileColumns = {
    id: sourceFiles.id,
    path: sourceFiles.path,
    language: sourceFiles.language,
    parser: sourceFiles.parser,
    loc: sourceFiles.loc,
    contentHash: sourceFiles.contentHash,
    layer: sourceFiles.layer,
    summary: sourceFiles.summary,
    plain: sourceFiles.plain,
    summarySource: sourceFiles.summarySource,
    sideEffects: sourceFiles.sideEffects,
    inCycle: sourceFiles.inCycle,
    isTest: sourceFiles.isTest,
    parseErrors: sourceFiles.parseErrors,
    skipped: sourceFiles.skipped,
  };

  return {
    async listFiles(userId, analysisId, f = {}) {
      const limit = clampLimit(f.limit);
      const conds: SQL[] = [owned(userId, analysisId)];
      if (f.layer) conds.push(eq(sourceFiles.layer, f.layer));
      if (f.language) conds.push(eq(sourceFiles.language, f.language));
      if (f.pathContains) conds.push(ilike(sourceFiles.path, `%${escapeLike(f.pathContains)}%`));
      if (f.inCycle !== undefined) conds.push(eq(sourceFiles.inCycle, f.inCycle));
      if (f.isTest !== undefined) conds.push(eq(sourceFiles.isTest, f.isTest));
      if (f.cursor) conds.push(sql`${sourceFiles.path} > ${decodeStringCursor(f.cursor)}`);
      const rows = await db
        .select(fileColumns)
        .from(sourceFiles)
        .innerJoin(analyses, eq(analyses.id, sourceFiles.analysisId))
        .where(and(...conds))
        .orderBy(asc(sourceFiles.path))
        .limit(limit + 1);
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return { items, nextCursor: rows.length > limit && last ? encodeStringCursor(last.path) : null };
    },

    async getFile(userId, analysisId, path) {
      const [file] = await db
        .select(fileColumns)
        .from(sourceFiles)
        .innerJoin(analyses, eq(analyses.id, sourceFiles.analysisId))
        .where(and(owned(userId, analysisId), eq(sourceFiles.path, path)))
        .limit(1);
      if (!file) return null;
      const symbols = await db
        .select({
          name: codeSymbols.name,
          kind: codeSymbols.kind,
          startLine: codeSymbols.startLine,
          endLine: codeSymbols.endLine,
          isAsync: codeSymbols.isAsync,
          isExported: codeSymbols.isExported,
          parent: codeSymbols.parent,
        })
        .from(codeSymbols)
        .where(eq(codeSymbols.fileId, file.id))
        .orderBy(asc(codeSymbols.startLine), asc(codeSymbols.name));
      const [content] = await db
        .select({ gz: sourceContents.contentGz })
        .from(sourceContents)
        .where(eq(sourceContents.fileId, file.id))
        .limit(1);
      return { ...file, symbols, content: content ? (await gunzip(content.gz)).toString('utf8') : null };
    },

    async listEdges(userId, analysisId, f = {}) {
      const limit = clampLimit(f.limit);
      const from = alias(sourceFiles, 'from_file');
      const to = alias(sourceFiles, 'to_file');
      const conds: SQL[] = [owned(userId, analysisId)];
      if (f.fromPath) conds.push(eq(from.path, f.fromPath));
      if (f.toPath) conds.push(eq(to.path, f.toPath));
      if (f.certainty) conds.push(eq(dependencyEdges.certainty, f.certainty));
      if (f.external === true) conds.push(isNotNull(dependencyEdges.externalPackage));
      if (f.external === false) conds.push(isNull(dependencyEdges.externalPackage));
      if (f.externalPackage) conds.push(eq(dependencyEdges.externalPackage, f.externalPackage));
      if (f.cursor) conds.push(sql`${dependencyEdges.id} > ${decodeStringCursor(f.cursor)}::uuid`);
      const rows = await db
        .select({
          id: dependencyEdges.id,
          from: from.path,
          to: to.path,
          specifier: dependencyEdges.specifier,
          kind: dependencyEdges.kind,
          certainty: dependencyEdges.certainty,
          externalPackage: dependencyEdges.externalPackage,
          typeOnly: dependencyEdges.typeOnly,
          line: dependencyEdges.line,
        })
        .from(dependencyEdges)
        .innerJoin(analyses, eq(analyses.id, dependencyEdges.analysisId))
        .innerJoin(from, eq(from.id, dependencyEdges.fromFileId))
        .leftJoin(to, eq(to.id, dependencyEdges.toFileId))
        .where(and(...conds))
        .orderBy(asc(dependencyEdges.id))
        .limit(limit + 1);
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return { items, nextCursor: rows.length > limit && last ? encodeStringCursor(last.id) : null };
    },

    async listFindings(userId, analysisId, f = {}) {
      const limit = clampLimit(f.limit);
      const offset = Math.max(0, Math.trunc(f.offset ?? 0));
      const conds: SQL[] = [owned(userId, analysisId)];
      if (f.severity) conds.push(eq(findings.severity, f.severity));
      if (f.kind) conds.push(eq(findings.kind, f.kind));
      if (f.category) conds.push(eq(findings.category, f.category));
      if (f.filePath) conds.push(eq(findings.filePath, f.filePath));
      if (f.ruleId) conds.push(eq(findings.ruleId, f.ruleId));
      const where = and(...conds);
      const [{ total }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(findings)
        .innerJoin(analyses, eq(analyses.id, findings.analysisId))
        .where(where);
      const rows = await db
        .select({
          id: findings.id,
          filePath: findings.filePath,
          ruleId: findings.ruleId,
          ruleSlug: findings.ruleSlug,
          title: findings.title,
          severity: findings.severity,
          confidence: findings.confidence,
          kind: findings.kind,
          category: findings.category,
          source: findings.source,
          startLine: findings.startLine,
          endLine: findings.endLine,
          evidence: findings.evidence,
          why: findings.why,
          remediation: findings.remediation,
          cwe: findings.cwe,
          fix: findings.fix,
          note: findings.note,
          fingerprint: findings.fingerprint,
          feedback: findingFeedback.status,
        })
        .from(findings)
        .innerJoin(analyses, eq(analyses.id, findings.analysisId))
        .leftJoin(
          findingFeedback,
          and(
            eq(findingFeedback.userId, analyses.userId),
            eq(findingFeedback.repositoryId, analyses.repositoryId),
            eq(findingFeedback.fingerprint, findings.fingerprint),
          ),
        )
        .where(where)
        .orderBy(SEVERITY_RANK, asc(findings.filePath), asc(findings.startLine), asc(findings.id))
        .limit(limit)
        .offset(offset);
      return { items: rows, total };
    },

    async listCallSites(userId, analysisId) {
      const rows = await db
        .select({ c: llmCallSites })
        .from(llmCallSites)
        .innerJoin(analyses, eq(analyses.id, llmCallSites.analysisId))
        .where(owned(userId, analysisId))
        .orderBy(
          sql`${llmCallSites.monthlyCostUsd} DESC NULLS LAST`,
          asc(llmCallSites.filePath),
          asc(llmCallSites.startLine),
          asc(llmCallSites.id),
        );
      return rows.map(r => r.c);
    },

    async listPrompts(userId, analysisId) {
      const rows = await db
        .select({ p: prompts })
        .from(prompts)
        .innerJoin(analyses, eq(analyses.id, prompts.analysisId))
        .where(owned(userId, analysisId))
        .orderBy(asc(prompts.filePath), asc(prompts.line), asc(prompts.id));
      return rows.map(r => r.p);
    },

    async listRecommendations(userId, analysisId) {
      const rows = await db
        .select({ r: recommendations })
        .from(recommendations)
        .innerJoin(analyses, eq(analyses.id, recommendations.analysisId))
        .where(owned(userId, analysisId))
        .orderBy(sql`${recommendations.savingHigh} DESC NULLS LAST`, asc(recommendations.id));
      return rows.map(r => r.r);
    },

    async getRecommendation(userId, recommendationId) {
      const [row] = await db
        .select({ r: recommendations })
        .from(recommendations)
        .innerJoin(analyses, eq(analyses.id, recommendations.analysisId))
        .where(and(eq(recommendations.id, recommendationId), eq(analyses.userId, userId)))
        .limit(1);
      return row?.r ?? null;
    },

    async graphSummary(userId, analysisId) {
      const [a] = await db.select({ id: analyses.id }).from(analyses).where(owned(userId, analysisId)).limit(1);
      if (!a) return null;
      const fileScope = eq(sourceFiles.analysisId, analysisId);
      const edgeScope = eq(dependencyEdges.analysisId, analysisId);
      const [totals] = await db
        .select({
          fileCount: sql<number>`count(*)::int`,
          loc: sql<number>`coalesce(sum(${sourceFiles.loc}), 0)::int`,
          filesInCycles: sql<number>`(count(*) FILTER (WHERE ${sourceFiles.inCycle}))::int`,
        })
        .from(sourceFiles)
        .where(fileScope);
      const byLayer = await db
        .select({ layer: sql<string>`coalesce(${sourceFiles.layer}, 'unknown')`, files: sql<number>`count(*)::int` })
        .from(sourceFiles)
        .where(fileScope)
        .groupBy(sql`1`)
        .orderBy(desc(sql`2`), asc(sql`1`));
      const byLanguage = await db
        .select({ language: sourceFiles.language, files: sql<number>`count(*)::int` })
        .from(sourceFiles)
        .where(fileScope)
        .groupBy(sourceFiles.language)
        .orderBy(desc(sql`2`), asc(sourceFiles.language));
      const byCertainty = await db
        .select({ certainty: dependencyEdges.certainty, count: sql<number>`count(*)::int` })
        .from(dependencyEdges)
        .where(edgeScope)
        .groupBy(dependencyEdges.certainty)
        .orderBy(asc(dependencyEdges.certainty));
      const [kinds] = await db
        .select({
          total: sql<number>`count(*)::int`,
          external: sql<number>`(count(*) FILTER (WHERE ${dependencyEdges.externalPackage} IS NOT NULL))::int`,
        })
        .from(dependencyEdges)
        .where(edgeScope);
      const topExternalPackages = await db
        .select({ name: sql<string>`${dependencyEdges.externalPackage}`, imports: sql<number>`count(*)::int` })
        .from(dependencyEdges)
        .where(and(edgeScope, isNotNull(dependencyEdges.externalPackage)))
        .groupBy(dependencyEdges.externalPackage)
        .orderBy(desc(sql`2`), asc(dependencyEdges.externalPackage))
        .limit(20);
      const topFanIn = await db
        .select({ path: sourceFiles.path, count: sql<number>`count(*)::int` })
        .from(dependencyEdges)
        .innerJoin(sourceFiles, eq(sourceFiles.id, dependencyEdges.toFileId))
        .where(edgeScope)
        .groupBy(sourceFiles.path)
        .orderBy(desc(sql`2`), asc(sourceFiles.path))
        .limit(10);
      const topFanOut = await db
        .select({ path: sourceFiles.path, count: sql<number>`count(*)::int` })
        .from(dependencyEdges)
        .innerJoin(sourceFiles, eq(sourceFiles.id, dependencyEdges.fromFileId))
        .where(and(edgeScope, isNotNull(dependencyEdges.toFileId)))
        .groupBy(sourceFiles.path)
        .orderBy(desc(sql`2`), asc(sourceFiles.path))
        .limit(10);
      return {
        fileCount: totals.fileCount,
        loc: totals.loc,
        filesInCycles: totals.filesInCycles,
        byLayer,
        byLanguage,
        edges: { total: kinds.total, external: kinds.external, internal: kinds.total - kinds.external, byCertainty },
        topExternalPackages,
        topFanIn,
        topFanOut,
      };
    },
  };
}
