import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { DataLayer } from '../../server/db';
import type { ExperimentOutcome } from '../../server/db/repositories/experiments';
import { DEFAULT_SETTINGS } from '../../server/db/repositories/userData';
import { createTestDataLayer, makeAnalysis, makeUser, sampleResults } from '../support/testDb';

let data: DataLayer;
beforeAll(async () => {
  ({ data } = await createTestDataLayer());
});
afterAll(async () => {
  await data.close();
});

const outcome = (decision: ExperimentOutcome['decision']): ExperimentOutcome => ({
  decision,
  reason: `n=60 ${decision}`,
  method: 'exact-binomial-noninferiority',
  nUsable: 58,
  minN: 184,
  meanDiff: -0.4,
  ciLow: -1.9,
  ciHigh: 1.1,
  deltaMargin: 2,
  alpha: 0.025,
  seed: 7,
  baselineMean: 91,
  candidateMean: 90.6,
  latency: { baselineP50: 800 },
  cost: { baselinePerCall: 0.01 },
  details: { examples: [{ score: 1 }] },
});

describe('settings', () => {
  it('returns defaults until saved, then upserts per user', async () => {
    const a = await makeUser(data);
    const b = await makeUser(data);
    expect(await data.userData.getSettings(a)).toEqual(DEFAULT_SETTINGS);
    await data.userData.saveSettings(a, { currency: 'USD', fxRate: 1, fxAsOf: '2026-02-03', defaultDelta: 3 });
    await data.userData.saveSettings(a, { currency: 'USD', fxRate: 1.5, fxAsOf: '2026-02-04', defaultDelta: 3 });
    expect(await data.userData.getSettings(a)).toEqual({ currency: 'USD', fxRate: 1.5, fxAsOf: '2026-02-04', defaultDelta: 3 });
    expect(await data.userData.getSettings(b)).toEqual(DEFAULT_SETTINGS);
  });
});

describe('finding feedback', () => {
  it('upserts one status per fingerprint, and null clears it', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    const repo = (await data.analyses.getForUser(u, a))!.repositoryId;
    expect(await data.userData.setFeedback(u, repo, 'fp1', 'accepted')).toBe(true);
    expect(await data.userData.setFeedback(u, repo, 'fp1', 'fixed')).toBe(true);
    expect(await data.userData.setFeedback(u, repo, 'fp2', 'false_positive')).toBe(true);
    expect(await data.userData.listFeedback(u, repo)).toEqual({ fp1: 'fixed', fp2: 'false_positive' });
    expect(await data.userData.setFeedback(u, repo, 'fp1', null)).toBe(true);
    expect(await data.userData.listFeedback(u, repo)).toEqual({ fp2: 'false_positive' });
  });
});

describe('provider keys', () => {
  it('keeps only the sealed blob and last4, one per provider, replaceable and deletable', async () => {
    const u = await makeUser(data);
    await data.userData.saveProviderKey(u, 'openai', { v: 1, ct: 'AAA' }, 'wxyz');
    await data.userData.saveProviderKey(u, 'openai', { v: 1, ct: 'BBB' }, 'abcd');
    await data.userData.saveProviderKey(u, 'anthropic', { v: 1, ct: 'CCC' }, '9999');
    expect(await data.userData.getSealedKey(u, 'openai')).toEqual({ v: 1, ct: 'BBB' });
    expect(await data.userData.providerKeyStatus(u)).toEqual({ openai: { last4: 'abcd' }, anthropic: { last4: '9999' } });
    expect(await data.userData.deleteProviderKey(u, 'openai')).toBe(true);
    expect(await data.userData.getSealedKey(u, 'openai')).toBeNull();
    expect(await data.userData.deleteProviderKey(u, 'openai')).toBe(false);
  });
});

describe('experiments and the verified-savings ledger', () => {
  it('records scores only, mirrors the decision on the recommendation and lists validated runs in the ledger', async () => {
    const u = await makeUser(data);
    const a = await makeAnalysis(data, u);
    const { recommendationIds } = await data.analyses.saveAnalysisResults(a, u, sampleResults());
    const rec = recommendationIds[0];

    const failedRun = (await data.experiments.create(u, rec, { inputsSource: 'synthetic', nSubmitted: 3, config: { delta: 2 } }))!;
    expect(failedRun).toMatchObject({ status: 'queued', decision: null, config: { delta: 2 } });
    expect((await data.experiments.markRunning(u, failedRun.id))!.status).toBe('running');
    expect((await data.experiments.fail(u, failedRun.id, 'provider 500'))!).toMatchObject({
      status: 'failed',
      errorMessage: 'provider 500',
    });
    expect(await data.experiments.complete(u, failedRun.id, outcome('failed'), [])).toBeNull(); // already finished
    expect((await data.readers.getRecommendation(u, rec))!.status).toBe('estimated'); // a crashed run must not change the status

    expect(await data.experiments.verifiedSavingsLedger(u)).toEqual([]);
    const ok = (await data.experiments.create(u, rec, { inputsSource: 'uploaded', nSubmitted: 3 }))!;
    const done = (await data.experiments.complete(u, ok.id, outcome('validated'), [
      {
        baselineScore: 100,
        candidateScore: 100,
        baselineLatencyMs: 800,
        candidateLatencyMs: 500,
        baselineCostUsd: 0.01,
        candidateCostUsd: 0.002,
      },
      { baselineScore: 80, candidateScore: 90 },
      { baselineScore: null, candidateScore: null },
    ]))!;
    expect(done).toMatchObject({
      status: 'completed',
      decision: 'validated',
      minN: 184,
      nUsable: 58,
      ciLow: -1.9,
      seed: 7,
      details: { examples: [{ score: 1 }] },
    });
    expect((await data.readers.getRecommendation(u, rec))!.status).toBe('validated');

    const samples = await data.experiments.listSamples(u, ok.id);
    expect(samples.map(s => s.idx)).toEqual([0, 1, 2]);
    expect(samples[0]).toMatchObject({ baselineScore: 100, candidateLatencyMs: 500, candidateCostUsd: 0.002 });
    expect(samples[2].baselineScore).toBeNull();
    expect(Object.keys(samples[0]).some(k => /input|text|prompt/i.test(k))).toBe(false); // privacy: no input text column exists

    const ledger = await data.experiments.verifiedSavingsLedger(u);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      experimentId: ok.id,
      recommendationId: rec,
      repository: 'acme/shop',
      title: 'Use a smaller model',
      savingLowUsd: 10,
      savingHighUsd: 40,
    });
    expect((await data.experiments.listForRecommendation(u, rec)).map(e => e.id)).toEqual([ok.id, failedRun.id]);
  });

  it('refuses to create an experiment for a missing recommendation', async () => {
    const u = await makeUser(data);
    expect(await data.experiments.create(u, crypto.randomUUID(), { inputsSource: 'uploaded', nSubmitted: 1 })).toBeNull();
  });

  it('the samples table has no column able to hold input text', async () => {
    const res = await data.handle.db.execute(
      sql`select column_name from information_schema.columns where table_name = 'evaluation_samples' order by 1`,
    );
    const cols = (res as unknown as { rows: { column_name: string }[] }).rows.map(r => r.column_name);
    expect(cols).toEqual([
      'baseline_cost_usd',
      'baseline_latency_ms',
      'baseline_score',
      'candidate_cost_usd',
      'candidate_latency_ms',
      'candidate_score',
      'experiment_id',
      'idx',
    ]);
  });
});
