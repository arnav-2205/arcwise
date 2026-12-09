/**
 * Server-sent-events helper for live job progress. The caller has already authenticated and authorised the
 * request and passes `getJob`. Works with Express and plain node:http objects.
 *
 * Wire format: `retry: 3000`, then `id: <seq>` / `event: progress` / `data: <ProgressEvent JSON>`; plus
 * `event: stale`, `event: done` (terminal job, stream then ends) and `event: reconnect` (max age reached).
 *
 * Design: the bus subscription is opened BEFORE the database snapshot is read, so no event can fall into the
 * gap; the snapshot is always sent first (even when Last-Event-ID is present, because it is idempotent state
 * and a client reconnecting to a finished job must still learn that it finished); afterwards only events with
 * seq greater than everything already delivered are sent. A periodic re-read of the job heals missed pub/sub
 * messages and drives stale detection.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TERMINAL_JOB_STATUSES, type JobRecord, type ProgressBus, type ProgressEvent } from '../contracts/jobs';
import { toProgressEvent } from './progressBus';
import { noopLogger, type QueueLogger } from './types';

export interface StreamProgressOptions {
  req: IncomingMessage;
  res: ServerResponse;
  getJob: () => Promise<JobRecord | null>;
  bus: ProgressBus;
  staleAfterMs: number;
  log?: QueueLogger;
  analysisId: string;
  /** Defaults shown; injectable for tests. */
  heartbeatMs?: number;
  maxAgeMs?: number;
  coalesceMs?: number;
  /** Poll interval used only while the bus subscription is unavailable. */
  fallbackPollMs?: number;
  retryMs?: number;
  now?: () => number;
}

export const SSE_HEARTBEAT_MS = 15_000;
export const SSE_MAX_AGE_MS = 10 * 60_000;

function parseLastEventId(req: IncomingMessage): number {
  const raw = req.headers['last-event-id'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v) return -1;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

/** Resolves when the stream has ended (client left, terminal state, max age) and everything is cleaned up. */
export function streamProgress(opts: StreamProgressOptions): Promise<void> {
  const { req, res, getJob, bus, analysisId } = opts;
  const log = opts.log ?? noopLogger;
  const now = opts.now ?? ((): number => Date.now());
  const heartbeatMs = opts.heartbeatMs ?? SSE_HEARTBEAT_MS;
  const maxAgeMs = opts.maxAgeMs ?? SSE_MAX_AGE_MS;
  const coalesceMs = opts.coalesceMs ?? 100;
  const fallbackPollMs = opts.fallbackPollMs ?? 2_000;

  return new Promise<void>(resolve => {
    let ended = false;
    let blocked = false;
    let lastSeq = parseLastEventId(req);
    let pending: ProgressEvent | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => Promise<void> | void) | null = null;
    let subscribed = false;
    let staleSent = false;
    let snapshotDone = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = (): void => {
      if (ended) return;
      ended = true;
      clearTimeout(flushTimer);
      clearTimeout(maxAgeTimer);
      clearInterval(heartbeatTimer);
      clearInterval(pollTimer);
      res.off('drain', onDrain);
      res.off('close', cleanup);
      res.off('error', onError);
      req.off('close', cleanup);
      req.off('error', onError);
      const unsub = unsubscribe;
      unsubscribe = null;
      void (async (): Promise<void> => {
        try {
          await unsub?.();
        } catch (err) {
          log.warn({ err, analysisId }, 'sse unsubscribe failed');
        } finally {
          resolve();
        }
      })();
    };
    const onError = (err: Error): void => {
      log.debug({ err, analysisId }, 'sse connection error');
      cleanup();
    };
    const onDrain = (): void => {
      blocked = false;
      flush();
    };

    const write = (chunk: string): void => {
      if (ended) return;
      const ok = res.write(chunk);
      (res as unknown as { flush?: () => void }).flush?.(); // compression middleware buffers otherwise
      if (!ok) blocked = true;
    };

    const finish = (): void => {
      if (ended) return;
      res.end();
      cleanup();
    };

    const frame = (event: string, data: unknown, id?: number): string =>
      `${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

    const sendProgress = (e: ProgressEvent): void => {
      lastSeq = Math.max(lastSeq, e.seq);
      write(frame('progress', e, e.seq));
      if (TERMINAL_JOB_STATUSES.includes(e.status)) {
        write(frame('done', { status: e.status }));
        finish();
      }
    };

    /** Backpressure: while the socket is full we keep only the newest event and send it on 'drain'. */
    function flush(): void {
      flushTimer = undefined;
      if (ended || blocked || !pending) return;
      const e = pending;
      pending = null;
      sendProgress(e);
    }

    const offer = (e: ProgressEvent): void => {
      if (ended || e.seq <= lastSeq) return;
      if (pending && pending.seq >= e.seq) return;
      pending = e;
      staleSent = false;
      if (!snapshotDone) return; // the snapshot must be the first event on the wire
      if (TERMINAL_JOB_STATUSES.includes(e.status)) {
        clearTimeout(flushTimer);
        flush(); // never delay the final event (if blocked it is sent on drain)
      } else if (!flushTimer && !blocked) {
        flushTimer = setTimeout(flush, coalesceMs);
      }
    };

    const checkStale = (rec: JobRecord): void => {
      if (staleSent || rec.status !== 'running') return;
      const hb = rec.heartbeatAt?.getTime() ?? rec.startedAt?.getTime() ?? rec.createdAt.getTime();
      const age = now() - hb;
      if (age > opts.staleAfterMs) {
        staleSent = true;
        write(frame('stale', { analysisId, heartbeatAgeMs: age }));
      }
    };

    const refresh = async (): Promise<void> => {
      try {
        const rec = await getJob();
        if (ended) return;
        if (!rec) {
          write(frame('gone', { analysisId }));
          finish();
          return;
        }
        offer(toProgressEvent(rec));
        checkStale(rec);
      } catch (err) {
        log.warn({ err, analysisId }, 'sse refresh failed');
      }
    };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    write(`retry: ${opts.retryMs ?? 3000}\n\n`);

    res.on('drain', onDrain);
    res.on('close', cleanup);
    res.on('error', onError);
    req.on('close', cleanup);
    req.on('error', onError);

    const maxAgeTimer = setTimeout(() => {
      write(frame('reconnect', { reason: 'max-age' }));
      finish();
    }, maxAgeMs);
    const heartbeatTimer = setInterval(() => {
      if (blocked) return;
      write(': heartbeat\n\n');
      void refresh();
    }, heartbeatMs);

    void (async (): Promise<void> => {
      try {
        const unsub = await bus.subscribe(analysisId, offer);
        if (ended) {
          // The client left while we were subscribing: do not leak the subscription.
          await unsub();
          return;
        }
        unsubscribe = unsub;
        subscribed = true;
      } catch (err) {
        log.warn({ err, analysisId }, 'sse bus subscribe failed; falling back to polling');
      }
      if (ended) return;
      if (!subscribed) pollTimer = setInterval(() => void refresh(), fallbackPollMs);

      // Snapshot first: sent directly (not through the dedupe), so late subscribers and reconnects are correct.
      let snap: JobRecord | null;
      try {
        snap = await getJob();
      } catch (err) {
        log.error({ err, analysisId }, 'sse snapshot failed');
        write(frame('error', { message: 'Could not load job state.' }));
        finish();
        return;
      }
      if (ended) return;
      if (!snap) {
        write(frame('gone', { analysisId }));
        finish();
        return;
      }
      const e = toProgressEvent(snap);
      const buffered = pending as ProgressEvent | null; // set by `offer` while we were reading the snapshot
      pending = null;
      snapshotDone = true;
      sendProgress(e);
      if (!ended) {
        checkStale(snap);
        if (buffered && buffered.seq > lastSeq) offer(buffered);
      }
    })();
  });
}
