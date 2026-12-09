import { TERMINAL_JOB_STATUSES, type JobRecord, type JobStateStore, type ProgressBus } from '../contracts/jobs';
import { toProgressEvent } from './progressBus';
import { noopLogger, type QueueLogger } from './types';

/**
 * Records a cancellation in the database (the source of truth) and publishes the resulting state.
 * Authorisation is the caller's job (the route already checked ownership); we reuse the record's own userId.
 * Returns null when the job does not exist, otherwise the record after the request.
 */
export async function recordCancel(
  store: JobStateStore,
  bus: ProgressBus,
  analysisId: string,
  log: QueueLogger = noopLogger,
): Promise<JobRecord | null> {
  const current = await store.get(analysisId);
  if (!current) return null;
  if (TERMINAL_JOB_STATUSES.includes(current.status)) return current;
  const updated = await store.requestCancel(analysisId, current.userId);
  if (updated) {
    try {
      await bus.publish(toProgressEvent(updated));
    } catch (err) {
      log.warn({ err, analysisId }, 'progress publish failed');
    }
  }
  return updated;
}
