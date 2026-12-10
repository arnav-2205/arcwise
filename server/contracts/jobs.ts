/**
 * CONTRACT: background-job state and progress. The DATABASE (analyses table) is the source of truth for job
 * state; BullMQ/Redis is only the transport and scheduler. Implemented by server/db (JobStateStore) and
 * server/queue (JobQueue, ProgressBus). Lead-owned: request changes, do not edit.
 */
import type { Stage } from '../../lib/types';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = ['completed', 'failed', 'cancelled'];

export interface JobRecord {
  id: string; // analysis id (also the queue job id: this is the dedupe key)
  userId: string;
  status: JobStatus;
  attempts: number;
  /** Monotonic counter bumped on every progress/state write. SSE clients use it to drop stale events. */
  seq: number;
  stages: Stage[];
  cancelRequested: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  workerId: string | null;
  createdAt: Date;
  startedAt: Date | null;
  /** Updated by the worker every few seconds while running. A running job whose heartbeat is old is stale. */
  heartbeatAt: Date | null;
  finishedAt: Date | null;
}

/** Atomic job-state transitions. Every method must be safe under concurrent callers (use conditional UPDATEs). */
export interface JobStateStore {
  get(id: string): Promise<JobRecord | null>;
  /** queued -> running, atomically; returns null if the job is not queued (someone else claimed it, or it was cancelled). Increments attempts. */
  claim(id: string, workerId: string): Promise<JobRecord | null>;
  /** Persist stage progress and bump seq. No-op (returns null) if the job is no longer running. */
  updateProgress(id: string, stages: Stage[]): Promise<JobRecord | null>;
  heartbeat(id: string, workerId: string): Promise<void>;
  complete(id: string): Promise<JobRecord | null>;
  /** running -> failed (final) or running -> queued (retry) depending on `willRetry`. */
  fail(id: string, error: { code: string; message: string }, willRetry: boolean): Promise<JobRecord | null>;
  /** Sets cancel_requested. If the job is still queued it becomes cancelled immediately. Returns the new record. */
  requestCancel(id: string, userId: string): Promise<JobRecord | null>;
  markCancelled(id: string): Promise<JobRecord | null>;
  isCancelRequested(id: string): Promise<boolean>;
  /** Jobs stuck in 'running' with a heartbeat older than `olderThanMs` (crashed worker). */
  findStale(olderThanMs: number): Promise<JobRecord[]>;
  /** running (stale) -> queued so a fresh worker can claim it. */
  requeueStale(id: string): Promise<JobRecord | null>;
  /** Oldest-first queued jobs, so an in-process queue can re-enqueue them after a restart. */
  findQueued(limit: number): Promise<JobRecord[]>;
}

export interface ProgressEvent {
  analysisId: string;
  seq: number;
  status: JobStatus;
  stages: Stage[];
  errorCode: string | null;
  errorMessage: string | null;
  /** Optional replay-validation progress, carried on the same stream. */
  replay?: { recommendationId: string; done: number; total: number } | null;
  at: string; // ISO time
}

/** Fan-out of progress events from workers to web processes (Redis pub/sub, or in-process for single-process dev). */
export interface ProgressBus {
  publish(event: ProgressEvent): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(analysisId: string, listener: (event: ProgressEvent) => void): Promise<() => Promise<void> | void>;
  close(): Promise<void>;
}
