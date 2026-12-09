import { createHash } from 'node:crypto';

/** Postgres allows 65,535 bind parameters per statement. Stay far below: at most this many parameters per INSERT. */
export const MAX_PARAMS_PER_STATEMENT = 20_000;

/** Splits rows into chunks so that `rows * columns` never exceeds MAX_PARAMS_PER_STATEMENT. */
export function chunkRows<T>(rows: readonly T[], columns: number): T[][] {
  const size = Math.max(1, Math.floor(MAX_PARAMS_PER_STATEMENT / Math.max(1, columns)));
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/** Looks through Drizzle's wrapped query errors (`cause`) for a Postgres SQLSTATE code. */
export function pgErrorCode(err: unknown): string | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object'; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

export const isUniqueViolation = (err: unknown): boolean => pgErrorCode(err) === '23505';

/** RFC 4122 version-5 UUID: deterministic, used by the legacy importer so reruns converge on the same ids. */
export function uuidv5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Truncates a Date to millisecond precision (what JavaScript can represent); keyset cursors rely on it. */
export const nowMs = (): Date => new Date();

export type Clock = () => Date;
