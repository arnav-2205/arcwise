/**
 * JobStateStore (server/contracts/jobs.ts) over the analyses table. The database is the source of truth for job state;
 * every transition is ONE conditional UPDATE ... WHERE <expected state> RETURNING, so concurrent callers (workers, the
 * stale-job reaper, a user pressing cancel) can never both win. No advisory locks, no SELECT FOR UPDATE, no session state.
 *
 * The worker-facing methods take no userId by contract (a worker is trusted infrastructure). `requestCancel` is user-facing
 * and filters on user_id inside the statement.
 */
import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { Stage } from '../../../lib/types';
import type { JobRecord, JobStateStore } from '../../contracts/jobs';
import type { Db } from '../client';
import { analyses } from '../schema';
import type { Clock } from '../util';

export interface JobStoreOptions {
  clock?: Clock;
  /** Heartbeat age after which a running job counts as stale for requeueStale (default 30 s, matches JOB_STALE_AFTER_MS). */
  staleAfterMs?: number;
}

const jobColumns = {
  id: analyses.id,
  userId: analyses.userId,
  status: analyses.status,
  attempts: analyses.attempts,
  seq: analyses.seq,
  stages: analyses.stages,
  cancelRequested: analyses.cancelRequested,
  errorCode: analyses.errorCode,
  errorMessage: analyses.errorMessage,
  workerId: analyses.workerId,
  createdAt: analyses.createdAt,
  startedAt: analyses.startedAt,
  heartbeatAt: analyses.heartbeatAt,
  finishedAt: analyses.finishedAt,
};

type JobRow = Pick<typeof analyses.$inferSelect, keyof typeof jobColumns>;
const toJob = (r: JobRow): JobRecord => ({ ...r, stages: r.stages as Stage[] });

export function createJobStateStore(db: Db, options: JobStoreOptions = {}): JobStateStore {
  const clock = options.clock ?? (() => new Date());
  const staleAfterMs = options.staleAfterMs ?? 30_000;
  const bump = sql`${analyses.seq} + 1`;
  const first = async (q: Promise<JobRow[]>): Promise<JobRecord | null> => {
    const rows = await q;
    return rows[0] ? toJob(rows[0]) : null;
  };

  return {
    get: id => first(db.select(jobColumns).from(analyses).where(eq(analyses.id, id)).limit(1)),

    claim: (id, workerId) =>
      first(
        db
          .update(analyses)
          .set({
            status: 'running',
            attempts: sql`${analyses.attempts} + 1`,
            seq: bump,
            workerId,
            startedAt: clock(),
            heartbeatAt: clock(),
            errorCode: null,
            errorMessage: null,
          })
          .where(and(eq(analyses.id, id), eq(analyses.status, 'queued')))
          .returning(jobColumns),
      ),

    updateProgress: (id, stages) =>
      first(
        db
          .update(analyses)
          .set({ stages, seq: bump, heartbeatAt: clock() })
          .where(and(eq(analyses.id, id), eq(analyses.status, 'running')))
          .returning(jobColumns),
      ),

    async heartbeat(id, workerId) {
      await db
        .update(analyses)
        .set({ heartbeatAt: clock() })
        .where(and(eq(analyses.id, id), eq(analyses.status, 'running'), eq(analyses.workerId, workerId)));
    },

    complete: id =>
      first(
        db
          .update(analyses)
          .set({ status: 'completed', seq: bump, finishedAt: clock() })
          .where(and(eq(analyses.id, id), eq(analyses.status, 'running')))
          .returning(jobColumns),
      ),

    fail: (id, error, willRetry) =>
      first(
        db
          .update(analyses)
          .set(
            willRetry
              ? // Back to the queue: release the worker and keep attempts so the next claim increments it.
                { status: 'queued', seq: bump, errorCode: error.code, errorMessage: error.message, workerId: null, heartbeatAt: null }
              : { status: 'failed', seq: bump, errorCode: error.code, errorMessage: error.message, finishedAt: clock() },
          )
          .where(and(eq(analyses.id, id), eq(analyses.status, 'running')))
          .returning(jobColumns),
      ),

    async requestCancel(id, userId) {
      const now = clock();
      // queued -> cancelled immediately; running -> only the flag is set (the worker observes it and calls markCancelled).
      const updated = await first(
        db
          .update(analyses)
          .set({
            cancelRequested: true,
            seq: bump,
            status: sql`CASE WHEN ${analyses.status} = 'queued' THEN 'cancelled'::analysis_status ELSE ${analyses.status} END`,
            finishedAt: sql`CASE WHEN ${analyses.status} = 'queued' THEN ${now.toISOString()}::timestamptz ELSE ${analyses.finishedAt} END`,
          })
          .where(and(eq(analyses.id, id), eq(analyses.userId, userId), inArray(analyses.status, ['queued', 'running'])))
          .returning(jobColumns),
      );
      if (updated) return updated;
      // Already terminal (or not the caller's): report the current state only if it is the caller's.
      return first(
        db
          .select(jobColumns)
          .from(analyses)
          .where(and(eq(analyses.id, id), eq(analyses.userId, userId)))
          .limit(1),
      );
    },

    markCancelled: id =>
      first(
        db
          .update(analyses)
          .set({ status: 'cancelled', cancelRequested: true, seq: bump, finishedAt: clock() })
          .where(and(eq(analyses.id, id), inArray(analyses.status, ['queued', 'running'])))
          .returning(jobColumns),
      ),

    async isCancelRequested(id) {
      const [row] = await db.select({ c: analyses.cancelRequested }).from(analyses).where(eq(analyses.id, id)).limit(1);
      return row?.c ?? false;
    },

    async findStale(olderThanMs) {
      const cutoff = new Date(clock().getTime() - olderThanMs);
      const rows = await db
        .select(jobColumns)
        .from(analyses)
        .where(
          and(
            eq(analyses.status, 'running'),
            or(lt(analyses.heartbeatAt, cutoff), and(isNull(analyses.heartbeatAt), lt(analyses.startedAt, cutoff))),
          ),
        );
      return rows.map(toJob);
    },

    async findQueued(limit) {
      const rows = await db
        .select(jobColumns)
        .from(analyses)
        .where(eq(analyses.status, 'queued'))
        .orderBy(asc(analyses.createdAt))
        .limit(Math.max(1, Math.min(limit, 1000)));
      return rows.map(toJob);
    },

    requeueStale(id) {
      const cutoff = new Date(clock().getTime() - staleAfterMs);
      return first(
        db
          .update(analyses)
          .set({ status: 'queued', seq: bump, workerId: null, heartbeatAt: null })
          .where(
            and(
              eq(analyses.id, id),
              eq(analyses.status, 'running'),
              or(lt(analyses.heartbeatAt, cutoff), and(isNull(analyses.heartbeatAt), lt(analyses.startedAt, cutoff))),
            ),
          )
          .returning(jobColumns),
      );
    },
  };
}
