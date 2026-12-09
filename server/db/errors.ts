/** Persistence-layer errors. Plain classes with a stable `code`; the HTTP layer maps them (EMAIL_TAKEN -> 409, NOT_FOUND -> 404). */
export class DbError extends Error {
  constructor(
    readonly code: 'EMAIL_TAKEN' | 'NOT_FOUND' | 'INVALID_CURSOR',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'DbError';
  }
}

export const emailTaken = (cause?: unknown): DbError => new DbError('EMAIL_TAKEN', 'An account with this email already exists.', { cause });
export const notFound = (what: string): DbError => new DbError('NOT_FOUND', `${what} not found.`);
export const invalidCursor = (): DbError => new DbError('INVALID_CURSOR', 'The pagination cursor is invalid.');
