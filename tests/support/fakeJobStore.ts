/**
 * In-memory JobStateStore with the same atomic semantics the real database implementation must have:
 * claim only from queued, conditional transitions, seq bumped on every write. Each method body runs
 * synchronously (no await between check and write), which is what a conditional UPDATE guarantees in SQL.
 */
import type { Stage } from '../../lib/types';
import type { JobRecord, JobStateStore } from '../../server/contracts/jobs';

export class FakeJobStore implements JobStateStore {
  readonly records = new Map<string, JobRecord>();
  /** Every transition, in order, for assertions: `${id}:${status}`. */
  readonly history: string[] = [];
  constructor(private readonly now: () => Date = () => new Date()) {}

  seed(id: string, userId = 'u1', patch: Partial<JobRecord> = {}): JobRecord {
    const rec: JobRecord = {
      id,
      userId,
      status: 'queued',
      attempts: 0,
      seq: 0,
      stages: [],
      cancelRequested: false,
      errorCode: null,
      errorMessage: null,
      workerId: null,
      createdAt: this.now(),
      startedAt: null,
      heartbeatAt: null,
      finishedAt: null,
      ...patch,
    };
    this.records.set(id, rec);
    return structuredClone(rec);
  }

  private snapshot(rec: JobRecord): JobRecord {
    return structuredClone(rec);
  }
  private touch(rec: JobRecord): void {
    rec.seq += 1;
    this.history.push(`${rec.id}:${rec.status}`);
  }

  async get(id: string): Promise<JobRecord | null> {
    const r = this.records.get(id);
    return r ? this.snapshot(r) : null;
  }

  async claim(id: string, workerId: string): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || r.status !== 'queued') return null;
    r.status = 'running';
    r.attempts += 1;
    r.workerId = workerId;
    r.startedAt ??= this.now();
    r.heartbeatAt = this.now();
    this.touch(r);
    return this.snapshot(r);
  }

  async updateProgress(id: string, stages: Stage[]): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || r.status !== 'running') return null;
    r.stages = structuredClone(stages);
    this.touch(r);
    return this.snapshot(r);
  }

  async heartbeat(id: string, workerId: string): Promise<void> {
    const r = this.records.get(id);
    if (r && r.status === 'running' && r.workerId === workerId) r.heartbeatAt = this.now();
  }

  async complete(id: string): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || r.status !== 'running') return null;
    r.status = 'completed';
    r.finishedAt = this.now();
    r.errorCode = null;
    r.errorMessage = null;
    this.touch(r);
    return this.snapshot(r);
  }

  async fail(id: string, error: { code: string; message: string }, willRetry: boolean): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || r.status !== 'running') return null;
    r.errorCode = error.code;
    r.errorMessage = error.message;
    if (willRetry) {
      r.status = 'queued';
      r.workerId = null;
    } else {
      r.status = 'failed';
      r.finishedAt = this.now();
    }
    this.touch(r);
    return this.snapshot(r);
  }

  async requestCancel(id: string, userId: string): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || r.userId !== userId) return null;
    if (r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled') return this.snapshot(r);
    r.cancelRequested = true;
    if (r.status === 'queued') {
      r.status = 'cancelled';
      r.finishedAt = this.now();
    }
    this.touch(r);
    return this.snapshot(r);
  }

  async markCancelled(id: string): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || (r.status !== 'running' && r.status !== 'queued')) return null;
    r.status = 'cancelled';
    r.cancelRequested = true;
    r.finishedAt = this.now();
    this.touch(r);
    return this.snapshot(r);
  }

  async isCancelRequested(id: string): Promise<boolean> {
    const r = this.records.get(id);
    return !!r && (r.cancelRequested || r.status === 'cancelled');
  }

  async findStale(olderThanMs: number): Promise<JobRecord[]> {
    const cutoff = this.now().getTime() - olderThanMs;
    return [...this.records.values()]
      .filter(r => r.status === 'running' && (r.heartbeatAt?.getTime() ?? 0) < cutoff)
      .map(r => this.snapshot(r));
  }

  async findQueued(limit: number): Promise<JobRecord[]> {
    return [...this.records.values()]
      .filter(r => r.status === 'queued')
      .slice(0, limit)
      .map(r => this.snapshot(r));
  }

  async requeueStale(id: string): Promise<JobRecord | null> {
    const r = this.records.get(id);
    if (!r || r.status !== 'running') return null;
    r.status = 'queued';
    r.workerId = null;
    this.touch(r);
    return this.snapshot(r);
  }
}
