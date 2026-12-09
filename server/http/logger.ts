/**
 * Structured JSON logging (pino). Secrets are redacted at the logger, so a careless `log.info({ req })`
 * cannot leak a cookie or password. Use child loggers to carry request/job ids.
 */
import pino, { type Logger } from 'pino';

/** Paths (pino-redact syntax) whose values are replaced by "[redacted]". */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.apiKey',
  '*.api_key',
  '*.secret',
  '*.key',
  '*.sealed',
  'headers.authorization',
  'headers.cookie',
  'password',
  'apiKey',
  'authorization',
  'cookie',
];

export function createLogger(level: string = 'info', destination?: pino.DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'arcwise' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      formatters: { level: label => ({ level: label }) },
    },
    destination,
  );
}

export type { Logger };
