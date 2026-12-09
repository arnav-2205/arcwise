import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Stage } from '../../lib/types';
import type { DataLayer } from '../../server/db';
import { chunkRows, MAX_PARAMS_PER_STATEMENT } from '../../server/db/util';
import { createTestDataLayer, makeAnalysis, makeUser } from '../support/testDb';

let data: DataLayer;
let now = new Date('2026-06-01T12:00:00.000Z');
const advance = (ms: number) => {
  now = new Date(now.getTime() + ms);
};

beforeAll(async () => {
  ({ data } = await createTestDataLayer({ clock: () => now, staleAfterMs: 30_000 }));
});
afterAll(async () => {
  await data.close();
});

const stage = (status: Stage['status']): Stage[] => [{ key: 'clone', label: 'Clone', status }];

describe('claim', () => {
  it('lets exactly one of 20 concurrent claimers win and counts one attempt', async () => {
    const u = await makeUser(data);
    const id = await makeAnalysis(data, u);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => data.jobs.claim(id, `worker-${i}`)));
    const winners = results.filter(r => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.status).toBe('running');
    expect(winners[0]!.attempts).toBe(1);
    const job = (await data.jobs.get(id))!;
    expect(job.workerId).toBe(winners[0]!.workerId);
    expect(job.attempts).toBe(1);
    expect(job.startedAt).toEqual(now);
  });

  it('refuses a job that is not queued', async () => {
    const u = await makeUser(data);
    const id = await makeAnalysis(data, u);
    await data.jobs.claim(id, 'w1');
    expect(await data.jobs.claim(id, 'w2')).toBeNull();
    expect(await data.jobs.get(crypto.randomUUID())).toBeNull();
  });
});

describe('progress and completion', () => {
  it('persists stages and bumps seq only while running; complete is final', async () => {
    const u = await makeUser(data);
    const id = await makeAnalysis(data, u);
    expect(await data.jobs.updateProgress(id, stage('running'))).toBeNull(); // still queued
    const claimed = (await data.jobs.claim(id, 'w'))!;
    const p1 = (await data.jobs.updateProgress(id, stage('running')))!;
    const p2 = (await data.jobs.updateProgress(id, stage('done')))!;
    expect(p1.seq).toBe(claimed.seq + 1);
    expect(p2.seq).toBe(claimed.seq + 2);
    expect(p2.stages).toEqual(stage('done'));
    const done = (await data.jobs.complete(id))!;
    expect(done.status).toBe('completed');
    expect(done.finishedAt).toEqual(now);
    expect(await data.jobs.complete(id)).toBeNull();
    expect(await data.jobs.updateProgress(id, stage('running'))).toBeNull();
    expect(await data.jobs.claim(id, 'late')).toBeNull();
  });
});

describe('fail', () => {
  it('willRetry returns the job to the queue with the error recorded; the next claim increments attempts', async () => {
    const u = await makeUser(data);
    const id = await makeAnalysis(data, u);
    await data.jobs.claim(id, 'w1');
    const retried = (await data.jobs.fail(id, { code: 'CLONE_TIMEOUT', message: 'slow' }, true))!;
    expect(retried).toMatchObject({
      status: 'queued',
      attempts: 1,
      errorCode: 'CLONE_TIMEOUT',
      errorMessage: 'slow',
      workerId: null,
      finishedAt: null,
    });
    const second = (await data.jobs.claim(id, 'w2'))!;
    expect(second.attempts).toBe(2);
    expect(second.errorCode).toBeNull(); // a fresh attempt starts without the previous error
    const failed = (await data.jobs.fail(id, { code: 'BOOM', message: 'final' }, false))!;
    expect(failed).toMatchObject({ status: 'failed', attempts: 2, errorCode: 'BOOM', finishedAt: now });
    expect(await data.jobs.fail(id, { code: 'X', message: 'y' }, true)).toBeNull(); // only running jobs can fail
  });
});

describe('cancel', () => {
  it('cancels a queued job immediately so it can no longer be claimed', async () => {
    const u = await makeUser(data);
    const id = await makeAnalysis(data, u);
    const r = (await data.jobs.requestCancel(id, u))!;
    expect(r).toMatchObject({ status: 'cancelled', cancelRequested: true, finishedAt: now });
    expect(await data.jobs.claim(id, 'w')).toBeNull();
  });

  it('only flags a running job; the worker then calls markCancelled', async () => {
    const u = await makeUser(data);
    const id = await makeAnalysis(data, u);
    await data.jobs.claim(id, 'w');
    expect(await data.jobs.isCancelRequested(id)).toBe(false);
    const r = (await data.jobs.requestCancel(id, u))!;
    expect(r).toMatchObject({ status: 'running', cancelRequested: true, finishedAt: null });
    expect(await data.jobs.isCancelRequested(id)).toBe(true);
    const c = (await data.jobs.markCancelled(id))!;
    expect(c).toMatchObject({ status: 'cancelled', finishedAt: now });
    expect(await data.jobs.markCancelled(id)).toBeNull();
  });

  it('requestCancel on a finished job reports its state without changing it, and another user gets null', async () => {
    const u = await makeUser(data);
    const other = await makeUser(data);
    const id = await makeAnalysis(data, u);
    await data.jobs.claim(id, 'w');
    await data.jobs.complete(id);
    expect(await data.jobs.requestCancel(id, u)).toMatchObject({ status: 'completed', cancelRequested: false });
    expect(await data.jobs.requestCancel(id, other)).toBeNull();
  });
});

describe('stale recovery', () => {
  it('finds and requeues only running jobs whose heartbeat is old, exactly once under concurrency', async () => {
    const u = await makeUser(data);
    const stale = await makeAnalysis(data, u);
    const fresh = await makeAnalysis(data, u);
    const queued = await makeAnalysis(data, u);
    await data.jobs.claim(stale, 'dead-worker');
    await data.jobs.claim(fresh, 'live-worker');
    advance(40_000);
    await data.jobs.heartbeat(fresh, 'live-worker');
    await data.jobs.heartbeat(stale, 'someone-else'); // wrong worker: must not refresh the heartbeat

    const found = (await data.jobs.findStale(30_000)).map(j => j.id);
    expect(found).toContain(stale);
    expect(found).not.toContain(fresh);
    expect(found).not.toContain(queued);

    expect(await data.jobs.requeueStale(fresh)).toBeNull();
    const results = await Promise.all(Array.from({ length: 5 }, () => data.jobs.requeueStale(stale)));
    expect(results.filter(r => r !== null)).toHaveLength(1);
    const job = (await data.jobs.get(stale))!;
    expect(job).toMatchObject({ status: 'queued', workerId: null, attempts: 1 });
    // A zombie worker that comes back cannot complete the requeued job, and a new worker can claim it.
    expect(await data.jobs.complete(stale)).toBeNull();
    expect((await data.jobs.claim(stale, 'new-worker'))!.attempts).toBe(2);
  });
});

describe('statement sizing', () => {
  it('chunks rows so no statement exceeds the parameter budget', () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => i);
    for (const cols of [3, 9, 16, 25]) {
      const chunks = chunkRows(rows, cols);
      expect(chunks.flat()).toHaveLength(rows.length);
      for (const c of chunks) expect(c.length * cols).toBeLessThanOrEqual(MAX_PARAMS_PER_STATEMENT);
    }
    expect(MAX_PARAMS_PER_STATEMENT).toBeLessThan(65_535 / 2);
  });
});

describe('findQueued', () => {
  it('returns only queued jobs, oldest first, honouring the limit', async () => {
    const { data: d } = await createTestDataLayer({ clock: () => now });
    const u = await makeUser(d);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      advance(1000);
      ids.push(await makeAnalysis(d, u));
    }
    await d.jobs.claim(ids[0]!, 'w1'); // running, no longer queued
    const queued = await d.jobs.findQueued(10);
    expect(queued.map(j => j.id)).toEqual([ids[1], ids[2]]);
    expect((await d.jobs.findQueued(1)).map(j => j.id)).toEqual([ids[1]]);
    await d.close();
  });
});
