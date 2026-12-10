import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { DatabaseHandle } from '../../server/db/client';
import type { DataLayer } from '../../server/db';
import { createTestDataLayer, makeAnalysis, makeUser, sampleResults } from '../support/testDb';
import type { AnalysisResultsInput, FileInput } from '../../server/db/types';

let handle: DatabaseHandle;
let data: DataLayer;

beforeAll(async () => {
  ({ handle, data } = await createTestDataLayer());
});
afterAll(async () => {
  await data.close();
});

const rowsOf = (res: unknown): Record<string, unknown>[] => (res as { rows: Record<string, unknown>[] }).rows;
const countWhere = async (table: string, analysisId: string): Promise<number> =>
  Number(rowsOf(await handle.db.execute(sql`select count(*)::int as n from ${sql.raw(table)} where analysis_id = ${analysisId}`))[0].n);

describe('create + idempotency', () => {
  it('returns the existing analysis for the same (user, idempotency key) and creates a new one otherwise', async () => {
    const u = await makeUser(data);
    const other = await makeUser(data);
    const repository = { source: 'github' as const, owner: 'acme', name: 'api' };
    const first = await data.analyses.create({ userId: u, repository, branch: 'main', idempotencyKey: 'k1' });
    const again = await data.analyses.create({ userId: u, repository, branch: 'main', idempotencyKey: 'k1' });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.analysis.id).toBe(first.analysis.id);
    // The same key under another user is independent.
    const foreign = await data.analyses.create({ userId: other, repository, branch: 'main', idempotencyKey: 'k1' });
    expect(foreign.created).toBe(true);
    expect(foreign.analysis.id).not.toBe(first.analysis.id);
    // No key: never deduplicated.
    const a = await data.analyses.create({ userId: u, repository, branch: 'main' });
    const b = await data.analyses.create({ userId: u, repository, branch: 'main' });
    expect(a.analysis.id).not.toBe(b.analysis.id);
    expect(a.analysis.repositoryId).toBe(first.analysis.repositoryId); // repository upserted, not duplicated
  });

  it('concurrent creates with one key converge on a single row', async () => {
    const u = await makeUser(data);
    const repository = { source: 'sample' as const, owner: 'sample', name: 'demo' };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => data.analyses.create({ userId: u, repository, branch: 'main', idempotencyKey: 'race' })),
    );
    expect(new Set(results.map(r => r.analysis.id)).size).toBe(1);
    expect(results.filter(r => r.created)).toHaveLength(1);
  });
});

describe('keyset pagination', () => {
  it('pages through every row exactly once, including rows with identical created_at', async () => {
    const u = await makeUser(data);
    const t1 = new Date('2026-03-01T10:00:00.000Z');
    const t2 = new Date('2026-03-01T11:00:00.000Z');
    const ids: string[] = [];
    // 5 rows share t1, 4 rows share t2, 3 distinct times.
    for (let i = 0; i < 5; i++) ids.push(await makeAnalysis(data, u, { createdAt: t1 }));
    for (let i = 0; i < 4; i++) ids.push(await makeAnalysis(data, u, { createdAt: t2 }));
    for (let i = 0; i < 3; i++) ids.push(await makeAnalysis(data, u, { createdAt: new Date(t1.getTime() + (i + 1) * 60_000 * 7) }));

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof data.analyses.listForUser>> = await data.analyses.listForUser(u, { limit: 2, cursor });
      seen.push(...page.items.map(i => i.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(6);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    expect([...seen].sort()).toEqual([...ids].sort());

    const full = await data.analyses.listForUser(u, { limit: 100 });
    expect(full.items.map(i => i.id)).toEqual(seen); // identical order whatever the page size
    expect(full.nextCursor).toBeNull();
    for (let i = 1; i < full.items.length; i++)
      expect(full.items[i - 1].createdAt.getTime()).toBeGreaterThanOrEqual(full.items[i].createdAt.getTime());
  });

  it('caps the limit at 100, filters by status/repository and rejects a malformed cursor', async () => {
    const u = await makeUser(data);
    const base = new Date('2026-04-01T00:00:00.000Z').getTime();
    const repo = await data.analyses.upsertRepository(u, { source: 'github', owner: 'acme', name: 'big' });
    await handle.db.execute(
      sql`insert into analyses (user_id, repository_id, branch, created_at, status)
          select ${u}::uuid, ${repo.id}::uuid, 'main', to_timestamp(${base / 1000} + g), case when g % 2 = 0 then 'completed'::analysis_status else 'queued'::analysis_status end
          from generate_series(1, 120) g`,
    );
    const page = await data.analyses.listForUser(u, { limit: 5000 });
    expect(page.items).toHaveLength(100);
    expect(page.nextCursor).not.toBeNull();
    const done = await data.analyses.listForUser(u, { limit: 100, status: 'completed' });
    expect(done.items).toHaveLength(60);
    expect(done.items.every(i => i.status === 'completed')).toBe(true);
    const otherRepo = await makeAnalysis(data, u, { repoName: 'small' });
    const onlySmall = await data.analyses.listForUser(u, { repositoryId: (await data.analyses.getForUser(u, otherRepo))!.repositoryId });
    expect(onlySmall.items.map(i => i.id)).toEqual([otherRepo]);
    await expect(data.analyses.listForUser(u, { cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  });
});

describe('saveAnalysisResults', () => {
  it('writes every table in one transaction and updates the analysis row', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    const stats = await data.analyses.saveAnalysisResults(a, u, sampleResults());
    expect(stats).toMatchObject({
      files: 3,
      symbols: 1,
      edges: 3,
      findings: 3,
      prompts: 1,
      callSites: 1,
      recommendations: 1,
      contentStored: 2,
      contentSkipped: 0,
    });
    const detail = await data.analyses.getForUser(u, a);
    expect(detail!.commitSha).toBe('abc123');
    expect(detail!.overview).toEqual({ description: 'demo', fileCount: 3 });
    expect(detail!.warnings).toEqual(['w1']);
    // The finding on a path that is not a file keeps its path with a null file link.
    const orphan = (await data.readers.listFindings(u, a, {})).items.find(f => f.fingerprint === 'fp-med');
    expect(orphan?.filePath).toBe('gone.ts');
    // The call site is linked to its prompt and the recommendation to its call site.
    const [cs] = await data.readers.listCallSites(u, a);
    const [p] = await data.readers.listPrompts(u, a);
    expect(cs.promptId).toBe(p.id);
    const [rec] = await data.readers.listRecommendations(u, a);
    expect(rec.callSiteId).toBe(cs.id);
    expect(stats.recommendationIds[0]).toBe(rec.id);
    expect(stats.callSiteIds.cs1).toBe(cs.id);
  });

  it('rolls back completely when a mid-write insert fails (no partial rows, analysis row untouched)', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    const bad: AnalysisResultsInput = sampleResults();
    bad.findings.push({ ...bad.findings[0] }); // duplicate fingerprint: fails AFTER files, edges, symbols were inserted
    await expect(data.analyses.saveAnalysisResults(a, u, bad)).rejects.toThrow();
    for (const table of ['source_files', 'dependency_edges', 'findings', 'llm_call_sites', 'prompts', 'recommendations']) {
      expect([table, await countWhere(table, a)]).toEqual([table, 0]);
    }
    const detail = await data.analyses.getForUser(u, a);
    expect(detail!.overview).toBeNull();
    expect(detail!.commitSha).toBeNull();
  });

  it('a failed re-save leaves the previous successful results intact', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    await data.analyses.saveAnalysisResults(a, u, sampleResults());
    const bad = sampleResults();
    bad.edges.push({ fromPath: 'nope.ts', toPath: null, specifier: 'x', kind: 'import', certainty: 'resolved' });
    await expect(data.analyses.saveAnalysisResults(a, u, bad)).rejects.toThrow(/unknown file/);
    expect(await countWhere('source_files', a)).toBe(3);
    expect(await countWhere('findings', a)).toBe(3);
  });

  it('re-saving replaces the previous attempt instead of duplicating it', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    await data.analyses.saveAnalysisResults(a, u, sampleResults());
    await data.analyses.saveAnalysisResults(a, u, sampleResults());
    expect(await countWhere('source_files', a)).toBe(3);
    expect(await countWhere('dependency_edges', a)).toBe(3);
    expect(await countWhere('llm_call_sites', a)).toBe(1);
  });

  it('bulk-writes more than 10,000 edges (chunked well below the 65,535 bind-parameter limit)', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    const files: FileInput[] = Array.from({ length: 300 }, (_, i) => ({
      path: `src/f${i}.ts`,
      language: 'typescript',
      parser: 'typescript-ast',
      loc: 1,
    }));
    // 12,000 edges * 9 columns = 108,000 parameters: this only succeeds if the writer chunks.
    const edges = Array.from({ length: 12_000 }, (_, i) => ({
      fromPath: `src/f${i % 300}.ts`,
      toPath: `src/f${(i * 7 + 1) % 300}.ts`,
      specifier: `./f${i}`,
      kind: 'import',
      certainty: 'resolved',
      line: i,
    }));
    const stats = await data.analyses.saveAnalysisResults(a, u, {
      files,
      edges,
      findings: [],
      prompts: [],
      callSites: [],
      recommendations: [],
    });
    expect(stats.edges).toBe(12_000);
    expect(await countWhere('dependency_edges', a)).toBe(12_000);
    const summary = await data.readers.graphSummary(u, a);
    expect(summary!.edges.total).toBe(12_000);
  }, 60_000);

  it('stores gzip-compressed source only within the per-file and per-analysis caps', async () => {
    const capped = await createTestDataLayer({ limits: { maxContentBytesPerFile: 20, maxContentBytesPerAnalysis: 30 } });
    try {
      const d = capped.data;
      const u = await makeUser(d);
      const a = await makeAnalysis(d, u);
      const f = (path: string, content: string): FileInput => ({ path, language: 'typescript', parser: 'none', loc: 1, content });
      const stats = await d.analyses.saveAnalysisResults(a, u, {
        files: [f('a.ts', 'x'.repeat(15)), f('big.ts', 'y'.repeat(21)), f('b.ts', 'z'.repeat(15)), f('c.ts', 'w'.repeat(10))],
        edges: [],
        findings: [],
        prompts: [],
        callSites: [],
        recommendations: [],
      });
      // a=15 stored (15), big=21 over the file cap, b=15 would make 30 (allowed: not above), c=10 would make 40 (over analysis cap)
      expect(stats.contentStored).toBe(2);
      expect(stats.contentSkipped).toBe(2);
      expect((await d.readers.getFile(u, a, 'a.ts'))!.content).toBe('x'.repeat(15));
      expect((await d.readers.getFile(u, a, 'big.ts'))!.content).toBeNull();
      expect((await d.readers.getFile(u, a, 'b.ts'))!.content).toBe('z'.repeat(15));
      expect((await d.readers.getFile(u, a, 'c.ts'))!.content).toBeNull();
      const raw = rowsOf(
        await capped.handle.db.execute(sql`select size_bytes, length(content_gz) as gz from source_contents order by size_bytes limit 1`),
      );
      expect(Number(raw[0].size_bytes)).toBe(15);
    } finally {
      await capped.data.close();
    }
  });
});

describe('readers', () => {
  let u: string;
  let a: string;
  beforeAll(async () => {
    u = await makeUser(data);
    a = await makeAnalysis(data, u);
    await data.analyses.saveAnalysisResults(a, u, sampleResults());
  });

  it('lists files with filters and path-keyset pagination', async () => {
    const all = await data.readers.listFiles(u, a, {});
    expect(all.items.map(f => f.path)).toEqual(['src/a.ts', 'src/b.ts', 'tests/a.test.ts']);
    const p1 = await data.readers.listFiles(u, a, { limit: 2 });
    const p2 = await data.readers.listFiles(u, a, { limit: 2, cursor: p1.nextCursor });
    expect([...p1.items, ...p2.items].map(f => f.path)).toEqual(all.items.map(f => f.path));
    expect(p2.nextCursor).toBeNull();
    expect((await data.readers.listFiles(u, a, { inCycle: true })).items.map(f => f.path)).toEqual(['src/b.ts']);
    expect((await data.readers.listFiles(u, a, { isTest: true })).items.map(f => f.path)).toEqual(['tests/a.test.ts']);
    expect((await data.readers.listFiles(u, a, { layer: 'service' })).items.map(f => f.path)).toEqual(['src/a.ts']);
    expect((await data.readers.listFiles(u, a, { pathContains: 'SRC/' })).items).toHaveLength(2);
    // LIKE wildcards in user input are literals.
    expect((await data.readers.listFiles(u, a, { pathContains: '%' })).items).toHaveLength(0);
  });

  it('returns a file with its symbols and decompressed content', async () => {
    const f = await data.readers.getFile(u, a, 'src/a.ts');
    expect(f!.content).toBe('export const a = 1;\n');
    expect(f!.symbols).toEqual([
      { name: 'run', kind: 'function', startLine: 1, endLine: 3, isAsync: true, isExported: true, parent: null },
    ]);
    expect(f!.sideEffects).toEqual(['llm']);
    expect((await data.readers.getFile(u, a, 'tests/a.test.ts'))!.content).toBeNull();
    expect(await data.readers.getFile(u, a, 'missing.ts')).toBeNull();
  });

  it('filters edges by endpoint, certainty and external package, with keyset paging', async () => {
    expect((await data.readers.listEdges(u, a, { fromPath: 'src/a.ts' })).items).toHaveLength(2);
    expect((await data.readers.listEdges(u, a, { toPath: 'src/a.ts' })).items.map(e => e.from)).toEqual(['tests/a.test.ts']);
    expect((await data.readers.listEdges(u, a, { certainty: 'heuristic' })).items).toHaveLength(1);
    const ext = await data.readers.listEdges(u, a, { external: true });
    expect(ext.items.map(e => [e.externalPackage, e.to])).toEqual([['openai', null]]);
    expect((await data.readers.listEdges(u, a, { external: false })).items).toHaveLength(2);
    const p1 = await data.readers.listEdges(u, a, { limit: 2 });
    const p2 = await data.readers.listEdges(u, a, { limit: 2, cursor: p1.nextCursor });
    expect(new Set([...p1.items, ...p2.items].map(e => e.id)).size).toBe(3);
  });

  it('sorts findings by severity, filters and paginates, and joins the user triage', async () => {
    const { items, total } = await data.readers.listFindings(u, a, {});
    expect(total).toBe(3);
    expect(items.map(f => f.severity)).toEqual(['critical', 'medium', 'low']);
    expect((await data.readers.listFindings(u, a, { severity: 'low' })).items).toHaveLength(1);
    expect((await data.readers.listFindings(u, a, { kind: 'confirmed' })).items.map(f => f.fingerprint)).toEqual(['fp-crit']);
    const page2 = await data.readers.listFindings(u, a, { limit: 1, offset: 1 });
    expect(page2.total).toBe(3);
    expect(page2.items.map(f => f.severity)).toEqual(['medium']);

    const repoId = (await data.analyses.getForUser(u, a))!.repositoryId;
    expect(await data.userData.setFeedback(u, repoId, 'fp-crit', 'false_positive')).toBe(true);
    const crit = (await data.readers.listFindings(u, a, { severity: 'critical' })).items[0];
    expect(crit.feedback).toBe('false_positive');
  });

  it('summarises the graph', async () => {
    const s = await data.readers.graphSummary(u, a);
    expect(s).toMatchObject({ fileCount: 3, loc: 19, filesInCycles: 1 });
    expect(s!.edges).toMatchObject({ total: 3, external: 1, internal: 2 });
    expect(s!.edges.byCertainty).toEqual([
      { certainty: 'heuristic', count: 1 },
      { certainty: 'resolved', count: 2 },
    ]);
    expect(s!.topExternalPackages).toEqual([{ name: 'openai', imports: 1 }]);
    expect(s!.topFanIn.map(f => f.path).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    expect(s!.topFanOut[0]).toEqual({ path: 'src/a.ts', count: 1 });
  });
});

describe('cross-user isolation', () => {
  it('every user-scoped method returns null / empty / false for another user, and leaves the owner data untouched', async () => {
    const owner = await makeUser(data, 'owner');
    const intruder = await makeUser(data, 'intruder');
    const a = await makeAnalysis(data, owner);
    const stats = await data.analyses.saveAnalysisResults(a, owner, sampleResults());
    const detail = (await data.analyses.getForUser(owner, a))!;
    const recId = stats.recommendationIds[0];
    const exp = (await data.experiments.create(owner, recId, { inputsSource: 'uploaded', nSubmitted: 1 }))!;
    await data.experiments.complete(
      owner,
      exp.id,
      {
        decision: 'validated',
        reason: 'r',
        method: 'm',
        nUsable: 1,
        minN: 1,
        meanDiff: 0,
        ciLow: 0,
        ciHigh: 0,
        deltaMargin: 2,
        alpha: 0.025,
        seed: 1,
        baselineMean: 1,
        candidateMean: 1,
        latency: {},
        cost: {},
      },
      [{ baselineScore: 1, candidateScore: 1 }],
    );
    await data.userData.addUsageImport(owner, a, { name: 'x', format: 'csv', rows: 1 });
    await data.userData.setFeedback(owner, detail.repositoryId, 'fp-crit', 'accepted');
    await data.userData.saveProviderKey(owner, 'openai', { sealed: true }, '1234');
    const [file] = (await data.readers.listFiles(owner, a)).items;

    expect(await data.analyses.getForUser(intruder, a)).toBeNull();
    expect((await data.analyses.listForUser(intruder)).items).toEqual([]);
    expect(await data.analyses.getRepository(intruder, detail.repositoryId)).toBeNull();
    expect(await data.analyses.previousCompleted(intruder, detail.repositoryId, 'main', new Date())).toBeNull();
    await expect(data.analyses.saveAnalysisResults(a, intruder, { ...sampleResults(), overview: { hacked: true } })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await data.analyses.deleteForUser(intruder, a)).toBe(false);

    expect((await data.readers.listFiles(intruder, a)).items).toEqual([]);
    expect(await data.readers.getFile(intruder, a, 'src/a.ts')).toBeNull();
    expect((await data.readers.listEdges(intruder, a)).items).toEqual([]);
    expect(await data.readers.listFindings(intruder, a)).toEqual({ items: [], total: 0 });
    expect(await data.readers.listCallSites(intruder, a)).toEqual([]);
    expect(await data.readers.listPrompts(intruder, a)).toEqual([]);
    expect(await data.readers.listRecommendations(intruder, a)).toEqual([]);
    expect(await data.readers.getRecommendation(intruder, recId)).toBeNull();
    expect(await data.readers.graphSummary(intruder, a)).toBeNull();

    expect(await data.userData.setFeedback(intruder, detail.repositoryId, 'fp-evil', 'fixed')).toBe(false);
    expect(await data.userData.listFeedback(intruder, detail.repositoryId)).toEqual({});
    expect(await data.userData.addUsageImport(intruder, a, { name: 'evil', format: 'csv', rows: 1 })).toBeNull();
    expect(await data.userData.listUsageImports(intruder, a)).toEqual([]);
    expect(await data.userData.getSealedKey(intruder, 'openai')).toBeNull();
    expect(await data.userData.providerKeyStatus(intruder)).toEqual({ openai: null, anthropic: null });
    expect(await data.userData.deleteProviderKey(intruder, 'openai')).toBe(false);

    expect(await data.experiments.create(intruder, recId, { inputsSource: 'uploaded', nSubmitted: 1 })).toBeNull();
    expect(await data.experiments.get(intruder, exp.id)).toBeNull();
    expect(await data.experiments.listForRecommendation(intruder, recId)).toEqual([]);
    expect(await data.experiments.listSamples(intruder, exp.id)).toEqual([]);
    expect(await data.experiments.verifiedSavingsLedger(intruder)).toEqual([]);
    expect(await data.experiments.markRunning(intruder, exp.id)).toBeNull();
    expect(await data.experiments.fail(intruder, exp.id, 'x')).toBeNull();
    expect(await data.jobs.requestCancel(a, intruder)).toBeNull();

    // The owner's data is intact: nothing above wrote.
    expect(await data.userData.listFeedback(owner, detail.repositoryId)).toEqual({ 'fp-crit': 'accepted' });
    expect((await data.analyses.getForUser(owner, a))!.overview).toEqual({ description: 'demo', fileCount: 3 });
    expect((await data.userData.listUsageImports(owner, a)).map(i => i.name)).toEqual(['x']);
    expect(await data.userData.getSealedKey(owner, 'openai')).toEqual({ sealed: true });
    expect((await data.analyses.getForUser(owner, a))!.status).toBe('queued');
    expect(file.path).toBe('src/a.ts');
  });
});
