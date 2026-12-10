/**
 * Request validation middleware (audit finding S-9: routes used to cast `req.body as {...}`).
 * Parses and replaces params/query/body with the validated, typed values. A failure is a ZodError, which the
 * central error handler turns into a 400 VALIDATION_FAILED with per-field details.
 */
import type { RequestHandler } from 'express';
import type { ZodTypeAny, z } from 'zod';

interface Schemas {
  params?: ZodTypeAny;
  query?: ZodTypeAny;
  body?: ZodTypeAny;
}

export function validate(schemas: Schemas): RequestHandler {
  return (req, _res, next) => {
    try {
      if (schemas.params) req.params = schemas.params.parse(req.params);
      if (schemas.query) Object.defineProperty(req, 'query', { value: schemas.query.parse(req.query), writable: true, configurable: true });
      if (schemas.body) req.body = schemas.body.parse(req.body ?? {});
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Typed accessor for values `validate()` already parsed. */
export const parsed = <S extends ZodTypeAny>(_schema: S, value: unknown): z.infer<S> => value as z.infer<S>;
