/**
 * One error model for the whole API. Handlers throw AppError (or let anything else propagate); the error
 * middleware turns it into a consistent JSON body. Internal details are logged, never returned.
 *
 *   { "error": { "code": "VALIDATION_FAILED", "message": "...", "requestId": "...", "details": [...] } }
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodIssue } from 'zod';
import type { Logger } from 'pino';
import { DbError } from '../db/errors';

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNPROCESSABLE'
  | 'UPSTREAM_FAILED'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE: 422,
  RATE_LIMITED: 429,
  UPSTREAM_FAILED: 502,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'AppError';
    this.status = STATUS[code];
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError('VALIDATION_FAILED', message, details);
export const unauthenticated = (message = 'Sign in to continue.') => new AppError('UNAUTHENTICATED', message);
export const forbidden = (message = 'You do not have access to this resource.') => new AppError('FORBIDDEN', message);
/** Also used for resources that exist but belong to someone else: never confirm existence across users. */
export const notFound = (what = 'Resource') => new AppError('NOT_FOUND', `${what} not found.`);
export const conflict = (message: string) => new AppError('CONFLICT', message);
export const unprocessable = (message: string, details?: unknown) => new AppError('UNPROCESSABLE', message, details);

export interface ErrorBody {
  error: { code: ErrorCode; message: string; requestId?: string; details?: unknown };
}

/** Express wraps sync handlers, but not rejected promises (Express 5 does; this keeps the intent explicit and testable). */
export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function notFoundHandler(): RequestHandler {
  return (req, _res, next) => next(new AppError('NOT_FOUND', `No route for ${req.method} ${req.path}.`));
}

/** Zod copies the received value into enum and literal messages; a secret typed into such a field must not come back in the body. */
function issueMessage(i: ZodIssue): string {
  if (i.code === 'invalid_enum_value') return `Must be one of: ${i.options.map(String).join(', ')}.`;
  if (i.code === 'invalid_literal') return `Must be ${JSON.stringify(i.expected)}.`;
  if (i.code === 'invalid_union_discriminator') return `Must be one of: ${i.options.map(String).join(', ')}.`;
  return i.message;
}

export function errorHandler(log: Logger) {
  return (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    let appErr: AppError;
    if (err instanceof AppError) appErr = err;
    else if (err instanceof ZodError)
      appErr = badRequest(
        'The request is not valid.',
        err.issues.map(i => ({ path: i.path.join('.'), message: issueMessage(i) })),
      );
    else if (err instanceof DbError && err.code === 'INVALID_CURSOR')
      appErr = badRequest('The pagination cursor is not valid. Start again from the first page.');
    else if (isBodyParserError(err))
      appErr =
        err.status === 413
          ? new AppError('PAYLOAD_TOO_LARGE', 'The request body is too large.')
          : badRequest('The request body is not valid JSON.');
    else appErr = new AppError('INTERNAL', 'Something went wrong on our side. Try again.', undefined, { cause: err });

    const requestId = (req as Request & { id?: string }).id;
    if (appErr.status >= 500) log.error({ err, requestId, path: req.path, method: req.method }, 'request failed');
    else log.debug({ code: appErr.code, requestId, path: req.path, method: req.method }, 'request rejected');

    const body: ErrorBody = {
      error: {
        code: appErr.code,
        message: appErr.message,
        requestId,
        ...(appErr.details !== undefined ? { details: appErr.details } : {}),
      },
    };
    res.status(appErr.status).json(body);
  };
}

function isBodyParserError(e: unknown): e is { status: number; type: string } {
  return (
    typeof e === 'object' &&
    e !== null &&
    'type' in e &&
    typeof (e as { type: unknown }).type === 'string' &&
    (e as { type: string }).type.startsWith('entity.')
  );
}
