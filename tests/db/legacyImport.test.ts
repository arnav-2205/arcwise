import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { gunzipSync } from 'node:zlib';
import type { DatabaseHandle } from '../../server/db/client';
import { applyLegacyPlan, formatReport, parseArgs, planLegacyImport, runLegacyImport } from '../../scripts/migrate-json-to-db';
import { uuidv5 } from '../../server/db/util';
import { createTestDb } from '../support/testDb';

let dir: string;
let handle: DatabaseHandle;
const FAKE_KEY = 'sk-' + 'Zy9Xw8Vv7Uu6Tt5Ss4Rr3Qq2Pp1Oo0'; // shaped like a provider key, not a real one

const site = (id: string, file: string, withPrompt: boolean) => ({
  id,
  file,
  fn: 'ask',
  lines: [10, 20],
  provider: 'OpenAI',
  api: 'chat.completions',
  model: 'gpt-4o',
  modelResolved: 'literal',
  inLoop: false,
  maxTokens: 500,
  streaming: false,
  tools: false,
  hasTimeout: false,
  hasRetry: false,
  systemPrompt: withPrompt
    ? { text: `You are a bot. key=${FAKE_KEY}`, tokens: 9, tokensEstimated: true, source: 'inline', static: true }
    : null,
  inputTokens: 300,
  outputTokens: 200,
  outputTokensSource: 'max-tokens',
  callsPerMonth: 1000,
  callsSource: 'default',
  monthlyCostUsd: 12.5,
  flags: ['no-timeout'],
  quality: 'proven',
});

const legacyAnalysis = {
  id: 'an1',
  ownerId: 'gh:123',
  repo: 'octo/shop',
  branch: 'main',
  commit: 'deadbeef',
  status: 'done',
  createdAt: '2026-05-01T10:00:00.000Z',
  source: 'github',
  stages: [{ key: 'clone', label: 'Clone', status: 'done' }],
  overview: { description: 'Shop', languages: [], frameworks: [], fileCount: 3, loc: 30 },
  graph: {
    nodes: [
      {
        id: 'src/a.ts',
        name: 'a.ts',
        file: 'src/a.ts',
        language: 'TypeScript',
        layer: 'service',
        loc: 10,
        functions: [{ name: 'ask', lines: [1, 5], async: true, exported: true }],
        sideEffects: ['llm'],
        summary: 's',
        plain: 'p',
        summarySource: 'structure',
        hash: 'h1',
        inCycle: true,
      },
      {
        id: 'src/b.ts',
        name: 'b.ts',
        file: 'src/b.ts',
        language: 'TypeScript',
        layer: 'data',
        loc: 20,
        functions: [],
        sideEffects: [],
        summary: 's',
        plain: 'p',
        summarySource: 'structure',
        hash: 'h2',
      },
      {
        id: 'tests/a.test.ts',
        name: 'a.test.ts',
        file: 'tests/a.test.ts',
        language: 'TypeScript',
        layer: 'service',
        loc: 5,
        functions: [],
        sideEffects: [],
        summary: 's',
        plain: 'p',
        summarySource: 'structure',
        hash: 'h3',
      },
    ],
    edges: [
      { from: 'src/a.ts', to: 'src/b.ts', type: 'imports' },
      { from: 'src/a.ts', to: 'ghost.ts', type: 'imports' },
    ],
    flows: [{ name: 'f', description: 'd', steps: ['src/a.ts'] }],
  },
  findings: [
    {
      id: 'f1',
      rule: 'empty-catch',
      title: 'Ignored',
      severity: 'low',
      confidence: 'high',
      category: 'Errors',
      source: 'rule',
      file: 'src/a.ts',
      lines: [3, 4],
      evidence: ['catch {}'],
      why: 'w',
    },
    {
      id: 'f2',
      rule: 'hardcoded-secret',
      ruleId: 'ARC-SEC-001',
      title: 'Secret',
      severity: 'critical',
      confidence: 'high',
      category: 'Secrets',
      source: 'rule',
      file: 'src/b.ts',
      lines: [1, 1],
      evidence: ['k'],
      why: 'w',
      kind: 'confirmed',
    },
    {
      rule: 'no-id',
      title: 'No id',
      severity: 'medium',
      confidence: 'low',
      category: 'Misc',
      source: 'llm',
      file: 'src/b.ts',
      lines: [2, 2],
      evidence: [],
      why: 'w',
    },
  ],
  feedback: { f1: 'false_positive' },
  callSites: [site('src/a.ts#ask', 'src/a.ts', true), site('src/b.ts#other', 'src/b.ts', false)],
  prompts: [],
  recommendations: [
    {
      id: 'r1',
      siteId: 'src/a.ts#ask',
      kind: 'model-fit',
      title: 'Smaller model',
      detail: 'd',
      saving: { low: 5, high: 9 },
      qualityRisk: 'low',
      status: 'proven',
      change: { del: [], add: [] },
      replayable: true,
    },
    {
      id: 'r2',
      siteId: 'missing#site',
      kind: 'output-cap',
      title: 'Orphan',
      detail: 'd',
      saving: null,
      qualityRisk: 'low',
      status: 'unvalidated',
      change: { del: [], add: [] },
      replayable: false,
    },
  ],
  validations: [
    {
      id: 'v1',
      recId: 'r1',
      siteId: 'src/a.ts#ask',
      createdAt: '2026-05-02T10:00:00.000Z',
      inputsSource: 'uploaded',
      n: 50,
      scoring: 'agreement',
      baseline: { model: 'gpt-4o', costPerCall: 0.01 },
      candidate: { model: 'gpt-4o-mini', costPerCall: 0.001 },
      meanDiff: 0,
      ci: [-1, 1],
      delta: 2,
      passed: true,
      examples: [{ input: 'SECRET CUSTOMER TEXT', baseline: 'b', candidate: 'c', score: 1 }],
      errors: 2,
      monthlySaving: 7,
    },
  ],
  ledger: [
    {
      id: 'l1',
      recId: 'r1',
      siteId: 'src/a.ts#ask',
      title: 'Smaller model',
      monthlySaving: 7,
      validationId: 'v1',
      createdAt: '2026-05-02T10:00:00.000Z',
    },
  ],
  usageImports: [{ name: 'usage.csv', format: 'openai', rows: 40, importedAt: '2026-05-03T00:00:00.000Z' }],
  pricingAsOf: '2026-01-01',
  llm: { used: false, estimatedTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: null },
  changes: null,
  warnings: ['w'],
};
const legacyRunning = {
  ...legacyAnalysis,
  id: 'an2',
  ownerId: 'guest:abc',
  repo: 'sample-repo',
  source: 'fixture',
  status: 'running',
  graph: null,
  findings: [],
  feedback: {},
  callSites: [],
  recommendations: [],
  validations: [],
  ledger: [],
  usageImports: [],
  prompts: [],
};

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else
        out[path.relative(root, p)] = createHash('sha256')
          .update(await readFile(p))
          .digest('hex');
    }
  };
  await walk(root);
  return out;
}

const rowsOf = (res: unknown): Record<string, unknown>[] => (res as { rows: Record<string, unknown>[] }).rows;
async function counts(h: DatabaseHandle): Promise<Record<string, number>> {
  const names = [
    'users',
    'repositories',
    'analyses',
    'source_files',
    'source_contents',
    'code_symbols',
    'dependency_edges',
    'findings',
    'prompts',
    'llm_call_sites',
    'recommendations',
    'evaluation_experiments',
    'finding_feedback',
    'user_settings',
    'provider_keys',
    'usage_imports',
  ];
  const out: Record<string, number> = {};
  for (const n of names) out[n] = Number(rowsOf(await h.db.execute(sql`select count(*)::int as c from ${sql.raw(n)}`))[0].c);
  return out;
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'arcwise-legacy-'));
  await mkdir(path.join(dir, 'analyses'));
  await mkdir(path.join(dir, 'sources'));
  const w = (f: string, v: unknown) => writeFile(path.join(dir, f), typeof v === 'string' ? v : JSON.stringify(v));
  await w('users.json', {
    'gh:123': {
      id: 'gh:123',
      login: 'octo',
      name: 'Octo Cat',
      avatarUrl: 'http://a/1',
      createdAt: '2026-01-01T00:00:00.000Z',
      token: { v: 1 },
    },
    'guest:abc': { id: 'guest:abc', login: 'guest-abc', name: 'Guest', avatarUrl: null, createdAt: '2026-02-01T00:00:00.000Z' },
    'u:mail': {
      id: 'u:mail',
      login: 'mail',
      name: 'Mail',
      avatarUrl: null,
      email: 'Mail@Example.com',
      passwordHash: 'scrypt$x',
      createdAt: '2026-03-01T00:00:00.000Z',
    },
  });
  await w('settings.json', {
    'gh:123': { currency: 'USD', fxRate: 1, fxAsOf: '2026-01-01', defaultDelta: 3 },
    'u:ghost': { currency: 'INR', fxRate: 83.5, fxAsOf: '2025-10-01', defaultDelta: 2 },
    'guest:abc': { currency: 'EUR' },
  });
  await w('feedback.json', { 'octo/shop': { f2: 'accepted', fx: 'bogus' }, 'unknown/repo': { z: 'fixed' } });
  await w('keys.json', { 'octo/shop': { openai: { v: 1, wrapped: 'w', wiv: 'i', wtag: 't', iv: 'i', tag: 't', ct: 'c' } } });
  await w(path.join('analyses', 'an1.json'), legacyAnalysis);
  await w(path.join('analyses', 'an2.json'), legacyRunning);
  await w(path.join('analyses', 'broken.json'), '{ this is not json');
  await w(path.join('analyses', 'weird.json'), { hello: 'world' });
  await w(path.join('sources', 'an1.json'), {
    'src/a.ts': `const key = "${FAKE_KEY}";\nexport const a = 1;\n`,
    'src/b.ts': 'export const b = 2;\n',
  });
  handle = await createTestDb();
});

afterAll(async () => {
  await handle.close();
  await rm(dir, { recursive: true, force: true });
});

describe('legacy importer', () => {
  it('--dry-run reports the plan and writes nothing (no database is needed at all)', async () => {
    const before = await counts(handle);
    const report = await runLegacyImport({ dataDir: dir, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.tables.analyses.planned).toBe(2);
    expect(report.tables.analyses.inserted).toBe(0);
    expect(await counts(handle)).toEqual(before);
    expect(Object.values(before).every(n => n === 0)).toBe(true);
    expect(formatReport(report)).toContain('DRY RUN');
  });

  it('imports the dataset with correct mapping, and reports corrupt files without failing', async () => {
    const report = await runLegacyImport({ dataDir: dir }, handle);
    const c = report.tables;
    expect(report.dryRun).toBe(false);
    // users: gh:123, guest:abc, u:mail + placeholder for settings owner u:ghost
    expect(c.users).toMatchObject({ planned: 4, inserted: 4 });
    expect(c.analyses.inserted).toBe(2);
    expect(c.source_files.inserted).toBe(3);
    expect(c.source_contents.inserted).toBe(2);
    expect(c.code_symbols.inserted).toBe(1);
    expect(c.dependency_edges.inserted).toBe(1); // the edge to the non-node "ghost.ts" is skipped
    expect(c.findings.inserted).toBe(3);
    expect(c.llm_call_sites.inserted).toBe(2);
    expect(c.prompts.inserted).toBe(1);
    expect(c.recommendations.inserted).toBe(1); // r2 has no call site
    expect(c.evaluation_experiments.inserted).toBe(1);
    expect(c.usage_imports.inserted).toBe(1);
    expect(c.user_settings.inserted).toBe(2); // the malformed entry is skipped
    expect(c.provider_keys.inserted).toBe(1);
    expect(c.finding_feedback.inserted).toBe(2); // f1 (from the analysis) + f2 (feedback.json); "bogus" and the unattributable repo are dropped
    expect(await counts(handle)).toMatchObject({ users: 4, analyses: 2, findings: 3 });

    expect(report.skipped.map(s => path.basename(s.file)).sort()).toEqual(['an1.json'.replace('an1', 'broken'), 'weird.json']);
    expect(report.notes.some(n => n.includes('unknown/repo'))).toBe(true);
    expect(report.notes.some(n => n.includes('GitHub access tokens'))).toBe(true);
  });

  it('maps statuses, identities, findings, decisions and redacts what it stores', async () => {
    const db = handle.db;
    const an = rowsOf(await db.execute(sql`select id, status, error_message, commit_sha from analyses order by commit_sha nulls last, id`));
    const byStatus = Object.fromEntries(an.map(r => [r.status as string, r]));
    expect(byStatus.completed.commit_sha).toBe('deadbeef');
    expect(byStatus.failed.error_message).toMatch(/never finished/);
    expect(an.map(r => r.id)).toContain(uuidv5('analysis:an1', '6f3c2d9a-5b1e-4c77-9a0d-3e8f1b2c4d55'));

    const users = rowsOf(await db.execute(sql`select email, github_id, password_hash from users order by github_id nulls first, email`));
    expect(users.map(u => [u.email, u.github_id])).toEqual(
      expect.arrayContaining([
        [null, '123'], // gh:<n> -> github_id
        [null, 'legacy:guest:abc'], // guest without email: synthetic github_id
        ['mail@example.com', null], // email lower-cased, no invented github id
        [null, 'legacy:u:ghost'], // placeholder
      ]),
    );

    const f = rowsOf(await db.execute(sql`select rule_id, rule_slug, fingerprint, source from findings order by fingerprint`));
    expect(f.find(r => r.fingerprint === 'f1')!.rule_id).toBe('ARC-LEGACY-empty-catch');
    expect(f.find(r => r.fingerprint === 'f2')!.rule_id).toBe('ARC-SEC-001');
    expect(f.filter(r => r.rule_id === 'ARC-LEGACY-no-id')).toHaveLength(1); // finding without an id still gets a stable fingerprint

    // The legacy gate's "passed" is NOT presented as a validated result by default.
    const ex = rowsOf(await db.execute(sql`select decision, method, n_submitted, n_usable, details from evaluation_experiments`))[0];
    expect(ex).toMatchObject({ decision: 'inconclusive', method: 'legacy-bootstrap-threshold', n_submitted: 50, n_usable: 48 });
    expect(JSON.stringify(ex.details)).not.toContain('SECRET CUSTOMER TEXT'); // example inputs are dropped, only scores kept
    expect(rowsOf(await db.execute(sql`select status from recommendations`))[0].status).toBe('inconclusive');

    const prompt = rowsOf(await db.execute(sql`select text_redacted from prompts`))[0].text_redacted as string;
    expect(prompt).toContain('You are a bot');
    expect(prompt).not.toContain(FAKE_KEY);
    const content = rowsOf(
      await db.execute(sql`select content_gz from source_contents c join source_files f on f.id = c.file_id where f.path = 'src/a.ts'`),
    )[0].content_gz as Uint8Array;
    const text = gunzipSync(Buffer.from(content)).toString('utf8');
    expect(text).not.toContain(FAKE_KEY);
    expect(text).toContain('export const a = 1;');

    const isTest = rowsOf(await db.execute(sql`select path, is_test from source_files order by path`)).map(r => [r.path, r.is_test]);
    expect(isTest).toEqual([
      ['src/a.ts', false],
      ['src/b.ts', false],
      ['tests/a.test.ts', true],
    ]);
  });

  it('rerunning converges: identical row counts and nothing newly inserted', async () => {
    const before = await counts(handle);
    const again = await runLegacyImport({ dataDir: dir }, handle);
    expect(await counts(handle)).toEqual(before);
    for (const [table, c] of Object.entries(again.tables)) expect([table, c.inserted]).toEqual([table, 0]);
    expect(again.tables.analyses.alreadyPresent).toBe(2);
  });

  it('never modifies the legacy files', async () => {
    const before = await snapshot(dir);
    await runLegacyImport({ dataDir: dir, dryRun: true });
    await runLegacyImport({ dataDir: dir }, handle);
    expect(await snapshot(dir)).toEqual(before);
  });

  it('--trust-legacy-validated maps a legacy pass to validated (converges separately on a fresh database)', async () => {
    const fresh = await createTestDb();
    try {
      const plan = await planLegacyImport({ dataDir: dir, trustLegacyValidated: true });
      await applyLegacyPlan(fresh.db, plan);
      expect(rowsOf(await fresh.db.execute(sql`select decision from evaluation_experiments`))[0].decision).toBe('validated');
      expect(rowsOf(await fresh.db.execute(sql`select status from recommendations`))[0].status).toBe('validated');
    } finally {
      await fresh.close();
    }
  });

  it('tolerates a missing data directory', async () => {
    const report = await runLegacyImport({ dataDir: path.join(dir, 'does-not-exist'), dryRun: true });
    expect(Object.values(report.tables).every(c => c.planned === 0)).toBe(true);
  });

  it('parses CLI flags and rejects unknown ones', () => {
    expect(parseArgs(['--dry-run', '--data-dir', 'x'])).toMatchObject({ dryRun: true, dataDir: 'x', trustLegacyValidated: false });
    expect(parseArgs(['--data-dir=y']).dataDir).toBe('y');
    expect(() => parseArgs(['--nope'])).toThrow(/Unknown argument/);
  });
});
