'use client';
import { FolderGit2, RefreshCw, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { relTime } from '../lib/client';
import type { AnalysisSummary } from '../lib/types';
import { filterHistory, isSampleRepo, statusInfo, type HistoryFilter } from './history';
import { request } from './net';

/** Kept for existing imports: [pill class, label] per status. New code should use statusInfo() from ./history. */
export const STATUS: Record<AnalysisSummary['status'], [string, string]> = {
  done: ['proven', 'Ready'],
  running: ['testing', 'Running'],
  queued: ['testing', 'Queued'],
  failed: ['atrisk', 'Failed'],
};

export default function RecentAnalyses() {
  const [list, setList] = useState<AnalysisSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<HistoryFilter>({ text: '', status: 'all' });
  const load = useCallback(() => {
    setLoadError(null);
    request<AnalysisSummary[]>('/analyses')
      .then(setList)
      .catch(e => setLoadError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  const remove = async (id: string) => {
    try {
      await request(`/analyses/${id}`, { method: 'DELETE' });
      setList(l => l?.filter(a => a.id !== id) ?? null);
      setConfirm(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (loadError)
    return (
      <div className="empty" role="alert">
        <p>Could not load your analyses. {loadError}</p>
        <button className="btn btn-ghost btn-sm" onClick={load}>
          <RefreshCw className="icon" aria-hidden />
          Try again
        </button>
      </div>
    );
  if (!list)
    return (
      <div className="stack" aria-busy="true" aria-label="Loading your analyses">
        {[0, 1, 2].map(i => (
          <div key={i} className="skel" style={{ height: 40 }} />
        ))}
      </div>
    );
  if (!list.length)
    return (
      <div className="empty">
        <FolderGit2 aria-hidden />
        <p>No analyses yet. Paste a repository above, or try a sample.</p>
      </div>
    );
  const shown = filterHistory(list, filter);
  return (
    <div className="rows">
      <div className="row wrap-ok" style={{ gap: 8, marginBottom: 6 }} role="search">
        <label className="sr" htmlFor="history-q">
          Search analyses by repository or branch
        </label>
        <input
          id="history-q"
          className="input input-sm"
          type="search"
          placeholder="Search by repository or branch"
          value={filter.text}
          onChange={e => setFilter(f => ({ ...f, text: e.target.value }))}
          style={{ flex: '1 1 220px' }}
        />
        <label className="sr" htmlFor="history-status">
          Filter by status
        </label>
        <select
          id="history-status"
          className="select input-sm"
          value={filter.status}
          onChange={e => setFilter(f => ({ ...f, status: e.target.value as HistoryFilter['status'] }))}
        >
          <option value="all">All statuses</option>
          <option value="active">Running or queued</option>
          <option value="done">Ready</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>
      <p className="sr" aria-live="polite">
        {shown.length} of {list.length} analyses shown
      </p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {!shown.length && <p className="small muted">No analysis matches these filters.</p>}
      {shown.map(a => {
        const st = statusInfo(a.status);
        return (
          <div key={a.id} className="item analysis-row">
            {confirm === a.id ? (
              <div className="row wrap-ok" style={{ gap: 10 }}>
                <span className="small" style={{ flex: '1 1 220px' }}>
                  Delete <b className="mono">{a.repo}</b> and everything found in it? This can’t be undone.
                </span>
                <button className="btn btn-sm" onClick={() => setConfirm(null)}>
                  Keep it
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => remove(a.id)}>
                  <Trash2 className="icon" aria-hidden />
                  Delete permanently
                </button>
              </div>
            ) : (
              <div className="row" style={{ gap: 12 }}>
                <Link
                  href={`/a/${a.id}`}
                  style={{ flex: 1, minWidth: 0, textDecoration: 'none', color: 'inherit', display: 'grid', gap: 3 }}
                >
                  <span className="item-top">
                    <span className="item-title mono" style={{ fontSize: '.88rem' }}>
                      {a.repo}
                    </span>
                    <span className="row" style={{ gap: 6 }}>
                      {isSampleRepo(a.repo) && <span className="pill syn">Sample</span>}
                      <span className={`pill ${st.cls}`}>{st.label}</span>
                    </span>
                  </span>
                  <span className="item-meta">
                    <span>
                      {a.branch}
                      {a.commit && a.commit !== 'fixture' ? ` · ${a.commit.slice(0, 7)}` : ''}
                    </span>
                    <span>{relTime(a.createdAt)}</span>
                  </span>
                </Link>
                <button
                  className="btn btn-quiet btn-sm delete-btn"
                  onClick={() => setConfirm(a.id)}
                  aria-label={`Delete analysis of ${a.repo}`}
                  title="Delete"
                >
                  <Trash2 className="icon" aria-hidden />
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
