/** Data layer entry point: `createDataLayer(handle)` returns every repository plus `close()`. */
import type { AuthStore } from '../contracts/auth';
import type { JobStateStore } from '../contracts/jobs';
import { createDatabase, type DatabaseHandle, type DatabaseOptions } from './client';
import { createAnalysesRepository, type AnalysesRepository } from './repositories/analyses';
import { createAuthRepository, type AuthRepository } from './repositories/authStore';
import { createExperimentsRepository, type ExperimentsRepository } from './repositories/experiments';
import { createJobStateStore } from './repositories/jobs';
import { createAnalysisReaders, type AnalysisReaders } from './repositories/readers';
import { createUserDataRepository, type UserDataRepository } from './repositories/userData';
import type { SaveLimits } from './types';
import type { Clock } from './util';

export interface DataLayerOptions {
  clock?: Clock;
  limits?: Partial<SaveLimits>;
  staleAfterMs?: number;
}

export interface DataLayer {
  handle: DatabaseHandle;
  /** AuthStore contract implementation (plus session housekeeping). */
  auth: AuthStore & AuthRepository;
  analyses: AnalysesRepository;
  readers: AnalysisReaders;
  userData: UserDataRepository;
  experiments: ExperimentsRepository;
  /** JobStateStore contract implementation. */
  jobs: JobStateStore;
  close(): Promise<void>;
}

export function createDataLayer(handle: DatabaseHandle, options: DataLayerOptions = {}): DataLayer {
  const { db } = handle;
  return {
    handle,
    auth: createAuthRepository(db, options.clock),
    analyses: createAnalysesRepository(db, options.clock, options.limits),
    readers: createAnalysisReaders(db),
    userData: createUserDataRepository(db, options.clock),
    experiments: createExperimentsRepository(db, options.clock),
    jobs: createJobStateStore(db, { clock: options.clock, staleAfterMs: options.staleAfterMs }),
    close: () => handle.close(),
  };
}

/** Convenience for the server entry point: connect (Neon via DATABASE_URL, else PGlite) and build the data layer. Does NOT migrate. */
export async function openDataLayer(options: DatabaseOptions & DataLayerOptions = {}): Promise<DataLayer> {
  return createDataLayer(await createDatabase(options), options);
}

export { createDatabase, type DatabaseHandle, type DatabaseOptions } from './client';
export { runMigrations } from './migrate';
export { DbError } from './errors';
export * from './types';
