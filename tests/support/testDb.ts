import { createDatabase, type DatabaseHandle } from '../../server/db/client';
import { runMigrations } from '../../server/db/migrate';
import { createDataLayer, type DataLayer, type DataLayerOptions } from '../../server/db';
import type { AnalysisResultsInput } from '../../server/db/types';

/** A fresh in-memory PGlite database with the real migrations applied. Close it in afterAll. */
export async function createTestDb(): Promise<DatabaseHandle> {
  const handle = await createDatabase({ dataDir: ':memory:' });
  await runMigrations(handle);
  return handle;
}

export async function createTestDataLayer(options: DataLayerOptions = {}): Promise<{ handle: DatabaseHandle; data: DataLayer }> {
  const handle = await createTestDb();
  return { handle, data: createDataLayer(handle, options) };
}

let counter = 0;
/** Creates a distinct password user and returns its id. */
export async function makeUser(data: DataLayer, label = 'u'): Promise<string> {
  counter++;
  const u = await data.auth.createUser({ email: `${label}${counter}@example.com`, name: label, passwordHash: 'x' });
  return u.id;
}

/** Creates a queued analysis for the user on a sample repository and returns its id. */
export async function makeAnalysis(
  data: DataLayer,
  userId: string,
  extra: { branch?: string; key?: string; createdAt?: Date; repoName?: string } = {},
): Promise<string> {
  const { analysis } = await data.analyses.create({
    userId,
    repository: { source: 'github', owner: 'acme', name: extra.repoName ?? 'shop' },
    branch: extra.branch ?? 'main',
    idempotencyKey: extra.key ?? null,
    createdAt: extra.createdAt,
  });
  return analysis.id;
}

/** A small but complete result set touching every table written by saveAnalysisResults. */
export function sampleResults(): AnalysisResultsInput {
  return {
    commitSha: 'abc123',
    overview: { description: 'demo', fileCount: 3 },
    graphMetrics: { fileCount: 3 },
    flows: [],
    warnings: ['w1'],
    llmUsage: { used: false },
    pricingSnapshot: { asOf: '2026-01-01' },
    changes: null,
    files: [
      {
        path: 'src/a.ts',
        language: 'typescript',
        parser: 'typescript-ast',
        loc: 10,
        layer: 'service',
        sideEffects: ['llm'],
        content: 'export const a = 1;\n',
        symbols: [{ name: 'run', kind: 'function', startLine: 1, endLine: 3, async: true, exported: true }],
      },
      {
        path: 'src/b.ts',
        language: 'typescript',
        parser: 'typescript-ast',
        loc: 5,
        layer: 'data',
        inCycle: true,
        content: 'export const b = 2;\n',
      },
      { path: 'tests/a.test.ts', language: 'typescript', parser: 'heuristic', loc: 4, isTest: true },
    ],
    edges: [
      { fromPath: 'src/a.ts', toPath: 'src/b.ts', specifier: './b', kind: 'import', certainty: 'resolved', line: 1 },
      {
        fromPath: 'src/a.ts',
        toPath: null,
        specifier: 'openai',
        kind: 'import',
        certainty: 'resolved',
        externalPackage: 'openai',
        line: 2,
      },
      {
        fromPath: 'tests/a.test.ts',
        toPath: 'src/a.ts',
        specifier: '../src/a',
        kind: 'import',
        certainty: 'heuristic',
        typeOnly: true,
        line: 1,
      },
    ],
    findings: [
      {
        filePath: 'src/a.ts',
        ruleId: 'ARC-SEC-001',
        title: 'low one',
        severity: 'low',
        confidence: 'high',
        category: 'secrets',
        startLine: 1,
        endLine: 1,
        fingerprint: 'fp-low',
      },
      {
        filePath: 'src/a.ts',
        ruleId: 'ARC-SEC-002',
        title: 'critical one',
        severity: 'critical',
        confidence: 'high',
        kind: 'confirmed',
        category: 'injection',
        startLine: 2,
        endLine: 2,
        evidence: ['x'],
        fingerprint: 'fp-crit',
      },
      {
        filePath: 'gone.ts',
        ruleId: 'ARC-SEC-003',
        title: 'orphan path',
        severity: 'medium',
        confidence: 'low',
        category: 'misc',
        startLine: 1,
        endLine: 1,
        fingerprint: 'fp-med',
      },
    ],
    prompts: [{ key: 'p1', name: 'SYSTEM', filePath: 'src/a.ts', line: 1, textRedacted: 'You are helpful', tokens: 4 }],
    callSites: [
      {
        key: 'cs1',
        filePath: 'src/a.ts',
        fn: 'run',
        startLine: 1,
        endLine: 3,
        provider: 'openai',
        api: 'chat.completions',
        model: 'gpt-4o',
        modelResolved: 'literal',
        outputTokensSource: 'max-tokens',
        callsSource: 'default',
        monthlyCostUsd: 120.5,
        quality: 'unvalidated',
        promptKey: 'p1',
      },
    ],
    recommendations: [
      {
        callSiteKey: 'cs1',
        kind: 'model-fit',
        title: 'Use a smaller model',
        savingLow: 10,
        savingHigh: 40,
        qualityRisk: 'medium',
        replayable: true,
      },
    ],
  };
}
