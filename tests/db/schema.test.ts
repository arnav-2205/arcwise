import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, buildPoolConfig, createPool, type DatabaseHandle } from '../../server/db/client';
import { runMigrations } from '../../server/db/migrate';
import type { DataLayer } from '../../server/db';
import * as t from '../../server/db/schema';
import { createTestDataLayer, makeAnalysis, makeUser, sampleResults } from '../support/testDb';

let handle: DatabaseHandle;
let data: DataLayer;

beforeAll(async () => {
  ({ handle, data } = await createTestDataLayer());
});
afterAll(async () => {
  await data.close();
});

const rowsOf = (res: unknown): Record<string, unknown>[] => (res as { rows: Record<string, unknown>[] }).rows;

describe('migrations', () => {
  it('create exactly the 19 required tables and are safely re-runnable', async () => {
    await runMigrations(handle); // second application must be a no-op, not an error
    await runMigrations(handle);
    const res = await handle.db.execute(sql`select table_name from information_schema.tables where table_schema = 'public' order by 1`);
    expect(rowsOf(res).map(r => r.table_name)).toEqual(
      [
        'analyses',
        'audit_events',
        'code_symbols',
        'dependency_edges',
        'evaluation_experiments',
        'evaluation_samples',
        'finding_feedback',
        'findings',
        'llm_call_sites',
        'prompts',
        'provider_keys',
        'recommendations',
        'repositories',
        'sessions',
        'source_contents',
        'source_files',
        'usage_imports',
        'user_settings',
        'users',
      ].sort(),
    );
  });

  it('apply from empty on a second independent database', async () => {
    const other = await createDatabase({ dataDir: ':memory:' });
    await runMigrations(other);
    const res = await other.db.execute(sql`select count(*)::int as n from information_schema.tables where table_schema = 'public'`);
    expect(Number(rowsOf(res)[0].n)).toBe(19);
    await other.close();
  });
});

describe('constraints', () => {
  it('rejects a duplicate email, case-insensitively, as EMAIL_TAKEN', async () => {
    await data.auth.createUser({ email: 'Dup@Example.com', name: null, passwordHash: 'h' });
    await expect(data.auth.createUser({ email: 'dup@example.COM', name: null, passwordHash: 'h' })).rejects.toMatchObject({
      code: 'EMAIL_TAKEN',
    });
  });

  it('rejects a user with neither email nor github id (CHECK) and a non-lowercase email', async () => {
    await expect(handle.db.insert(t.users).values({ name: 'ghost' })).rejects.toThrow();
    await expect(handle.db.insert(t.users).values({ email: 'UPPER@x.io' })).rejects.toThrow();
  });

  it('rejects rows that violate foreign keys', async () => {
    await expect(
      handle.db.insert(t.analyses).values({ userId: crypto.randomUUID(), repositoryId: crypto.randomUUID(), branch: 'main' }),
    ).rejects.toThrow();
  });

  it('rejects an invalid enum value', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    await expect(handle.db.execute(sql`update analyses set status = 'done' where id = ${a}`)).rejects.toThrow();
  });
});

describe('cascades', () => {
  it('deleting an analysis removes every child row', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    const stats = await data.analyses.saveAnalysisResults(a, u, sampleResults());
    await data.userData.addUsageImport(u, a, { name: 'u.csv', format: 'csv', rows: 3 });
    const exp = await data.experiments.create(u, stats.recommendationIds[0], { inputsSource: 'uploaded', nSubmitted: 2 });
    await data.experiments.complete(u, exp!.id, outcome(), [{ baselineScore: 1, candidateScore: 1 }]);

    const before = await childCounts(a);
    expect(Object.values(before).every(n => n > 0)).toBe(true);
    expect(await data.analyses.deleteForUser(u, a)).toBe(true);
    const after = await childCounts(a);
    expect(Object.values(after).every(n => n === 0)).toBe(true);
  });

  it('deleting a user removes every row it owns (checked on an isolated database); audit rows survive with a null user', async () => {
    const iso = await createTestDataLayer();
    try {
      const d = iso.data;
      const u = await makeUser(d);
      const a = await makeAnalysis(d, u);
      const stats = await d.analyses.saveAnalysisResults(a, u, sampleResults());
      const repoId = (await d.analyses.getForUser(u, a))!.repositoryId;
      await d.auth.createSession({ tokenHash: 'h-' + u, userId: u, expiresAt: new Date(Date.now() + 1e6), userAgent: null });
      await d.userData.saveSettings(u, { currency: 'USD', fxRate: 1, fxAsOf: '2026-01-01', defaultDelta: 2 });
      await d.userData.saveProviderKey(u, 'openai', { v: 1 }, 'abcd');
      await d.userData.setFeedback(u, repoId, 'fp-crit', 'accepted');
      const exp = await d.experiments.create(u, stats.recommendationIds[0], { inputsSource: 'uploaded', nSubmitted: 1 });
      await d.experiments.complete(u, exp!.id, outcome(), [{ baselineScore: 1, candidateScore: 0 }]);
      await d.auth.recordAudit({ userId: u, eventType: 'auth.login' });

      await iso.handle.db.delete(t.users).where(eq(t.users.id, u));

      const tables = [
        'users',
        'sessions',
        'repositories',
        'analyses',
        'user_settings',
        'provider_keys',
        'finding_feedback',
        'evaluation_experiments',
        'evaluation_samples',
        'findings',
        'source_files',
        'source_contents',
        'code_symbols',
        'dependency_edges',
        'llm_call_sites',
        'prompts',
        'recommendations',
      ];
      for (const name of tables) {
        const res = await iso.handle.db.execute(sql`select count(*)::int as n from ${sql.raw(name)}`);
        expect([name, Number(rowsOf(res)[0].n)]).toEqual([name, 0]);
      }
      const audit = await iso.handle.db.select().from(t.auditEvents).where(eq(t.auditEvents.eventType, 'auth.login'));
      expect(audit).toHaveLength(1);
      expect(audit[0].userId).toBeNull();
    } finally {
      await iso.data.close();
    }
  });
});

describe('connection configuration (no network)', () => {
  it('derives pool limits and verified TLS from a Neon-style pooled URL without leaking sslmode to pg', () => {
    const cfg = buildPoolConfig('postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/db?sslmode=require&channel_binding=require', {
      poolMax: 7,
    });
    expect(cfg.max).toBe(7);
    expect(cfg.idleTimeoutMillis).toBe(30_000);
    expect(cfg.connectionTimeoutMillis).toBe(10_000);
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
    expect(cfg.connectionString).not.toContain('sslmode');
    expect(cfg.connectionString).not.toContain('channel_binding');
    expect(cfg.connectionString).toContain('ep-x-pooler');
  });

  it('honours sslmode=disable and no-verify, and defaults the pool max to 10', () => {
    expect(buildPoolConfig('postgres://u:p@localhost/db?sslmode=disable').ssl).toBe(false);
    expect(buildPoolConfig('postgres://u:p@h/db?sslmode=no-verify').ssl).toEqual({ rejectUnauthorized: false });
    const plain = buildPoolConfig('postgres://u:p@localhost/db');
    expect(plain.ssl).toBeUndefined();
    expect(plain.max).toBe(10);
  });

  it('logs pool errors instead of crashing, then drains gracefully', async () => {
    const error = vi.fn();
    const pool = createPool('postgres://u:p@127.0.0.1:1/db', { logger: { error } });
    expect(() => pool.emit('error', new Error('connection terminated'))).not.toThrow();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: 'connection terminated' }), expect.any(String));
    await pool.end();
  });

  it('createDatabase with a URL builds a postgres handle lazily (no connection until first query) and closes twice safely', async () => {
    const h = await createDatabase({ databaseUrl: 'postgres://u:p@127.0.0.1:1/db', poolMax: 2 });
    expect(h.kind).toBe('postgres');
    await h.close();
    await h.close();
  });
});

function outcome() {
  return {
    decision: 'validated' as const,
    reason: 'ok',
    method: 'paired-bootstrap-percentile',
    nUsable: 1,
    minN: 1,
    meanDiff: 0,
    ciLow: -1,
    ciHigh: 1,
    deltaMargin: 2,
    alpha: 0.025,
    seed: 1,
    baselineMean: 90,
    candidateMean: 90,
    latency: {},
    cost: {},
  };
}

async function childCounts(analysisId: string): Promise<Record<string, number>> {
  const q = async (text: ReturnType<typeof sql>) => Number(rowsOf(await handle.db.execute(text))[0].n);
  return {
    files: await q(sql`select count(*)::int n from source_files where analysis_id = ${analysisId}`),
    contents: await q(
      sql`select count(*)::int n from source_contents c join source_files f on f.id = c.file_id where f.analysis_id = ${analysisId}`,
    ),
    symbols: await q(
      sql`select count(*)::int n from code_symbols c join source_files f on f.id = c.file_id where f.analysis_id = ${analysisId}`,
    ),
    edges: await q(sql`select count(*)::int n from dependency_edges where analysis_id = ${analysisId}`),
    findings: await q(sql`select count(*)::int n from findings where analysis_id = ${analysisId}`),
    callSites: await q(sql`select count(*)::int n from llm_call_sites where analysis_id = ${analysisId}`),
    prompts: await q(sql`select count(*)::int n from prompts where analysis_id = ${analysisId}`),
    recs: await q(sql`select count(*)::int n from recommendations where analysis_id = ${analysisId}`),
    imports: await q(sql`select count(*)::int n from usage_imports where analysis_id = ${analysisId}`),
    experiments: await q(
      sql`select count(*)::int n from evaluation_experiments e join recommendations r on r.id = e.recommendation_id where r.analysis_id = ${analysisId}`,
    ),
    samples: await q(
      sql`select count(*)::int n from evaluation_samples s join evaluation_experiments e on e.id = s.experiment_id join recommendations r on r.id = e.recommendation_id where r.analysis_id = ${analysisId}`,
    ),
  };
}
