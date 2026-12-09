import type { Logger } from 'pino';

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by requestId(). */
    id: string;
    /** Request-scoped logger carrying the request id. */
    log: Logger;
  }
}

export {};
