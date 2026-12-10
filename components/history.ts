// Status labels and filtering for analysis lists (home and workspace rail). Pure, unit-tested in tests/ui.

/** Status values the UI understands; unknown future values get a neutral fallback instead of crashing. */
const KNOWN: Record<string, [cls: string, label: string]> = {
  done: ['proven', 'Ready'],
  completed: ['proven', 'Ready'],
  running: ['testing', 'Running'],
  queued: ['testing', 'Queued'],
  failed: ['atrisk', 'Failed'],
  cancelled: ['unvalidated', 'Cancelled'],
  canceled: ['unvalidated', 'Cancelled'],
};

export function statusInfo(status: string): { cls: string; label: string } {
  const k = KNOWN[status];
  return k ? { cls: k[0], label: k[1] } : { cls: 'unvalidated', label: status ? status[0].toUpperCase() + status.slice(1) : 'Unknown' };
}

export const isActiveStatus = (s: string) => s === 'queued' || s === 'running';

/** Sample analyses come from bundled fixtures; their repo is `sample/<name>`. */
export const isSampleRepo = (repo: string) => repo.startsWith('sample/');

export interface HistoryFilter {
  text: string;
  status: 'all' | 'active' | 'done' | 'failed' | 'cancelled';
}

export function filterHistory<T extends { repo: string; branch: string; status: string }>(list: readonly T[], f: HistoryFilter): T[] {
  const words = f.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter(a => {
    const st = a.status;
    const okStatus =
      f.status === 'all' ||
      (f.status === 'active' && isActiveStatus(st)) ||
      (f.status === 'done' && (st === 'done' || st === 'completed')) ||
      (f.status === 'failed' && st === 'failed') ||
      (f.status === 'cancelled' && (st === 'cancelled' || st === 'canceled'));
    const hay = `${a.repo} ${a.branch}`.toLowerCase();
    return okStatus && words.every(w => hay.includes(w));
  });
}
