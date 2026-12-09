/**
 * Error classification for job outcomes.
 *
 * Retryable: network / transient failures, timeouts, upstream 408/425/429/5xx, worker shutdown.
 * NOT retryable: validation and limit errors, cancellation, anything explicitly marked `retryable: false`.
 * Unknown errors are treated as retryable (bounded by JOB_MAX_ATTEMPTS) because most are transient infra errors.
 */

export type AbortKind = 'cancel' | 'timeout' | 'shutdown';

/** The `reason` an AbortController is aborted with, so runJob can tell why the signal fired. */
export class JobAbortReason extends Error {
  constructor(readonly kind: AbortKind) {
    super(`job aborted: ${kind}`);
    this.name = 'JobAbortReason';
  }
}

export function abortKindOf(signal: AbortSignal): AbortKind | null {
  if (!signal.aborted) return null;
  const r: unknown = signal.reason;
  return r instanceof JobAbortReason ? r.kind : 'cancel';
}

/** Throw from a processor to control retry behaviour explicitly. */
export class JobError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'JobError';
  }
}

export interface ClassifiedError {
  code: string;
  message: string;
  retryable: boolean;
}

const NON_RETRYABLE_NAMES = /^(ValidationError|ZodError|LimitError|LimitExceededError|BadRequestError|ForbiddenError|NotFoundError)$/;
const NON_RETRYABLE_CODES = new Set(['VALIDATION', 'VALIDATION_ERROR', 'LIMIT', 'LIMIT_EXCEEDED', 'BAD_REQUEST', 'FORBIDDEN', 'NOT_FOUND']);
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function prop(err: unknown, key: string): unknown {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}

export function classifyError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown error';
  const explicit = prop(err, 'retryable');
  const rawCode = prop(err, 'code');
  const code = typeof rawCode === 'string' && rawCode ? rawCode : undefined;
  const rawName = prop(err, 'name');
  const name = typeof rawName === 'string' ? rawName : '';
  const status = prop(err, 'status') ?? prop(err, 'statusCode');

  if (typeof explicit === 'boolean') return { code: code ?? (explicit ? 'TRANSIENT' : 'FAILED'), message, retryable: explicit };
  if (NON_RETRYABLE_NAMES.test(name) || (code && NON_RETRYABLE_CODES.has(code.toUpperCase()))) {
    return { code: code ?? 'VALIDATION', message, retryable: false };
  }
  if (typeof status === 'number') {
    if (status === 408 || status === 425 || status === 429 || status >= 500) return { code: `HTTP_${status}`, message, retryable: true };
    if (status >= 400) return { code: `HTTP_${status}`, message, retryable: false };
  }
  if (code && TRANSIENT_CODES.has(code)) return { code, message, retryable: true };
  return { code: code ?? 'INTERNAL', message, retryable: true };
}
