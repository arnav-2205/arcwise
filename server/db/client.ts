/**
 * Database handle factory.
 *
 *  - With a URL: node-postgres `Pool` (Neon POOLED URL = PgBouncer transaction mode). No session state, no LISTEN/NOTIFY,
 *    no advisory locks and no named prepared statements are used at runtime, so it is safe behind PgBouncer.
 *  - Without a URL: PGlite (embedded Postgres in WASM), persisted under `dataDir` or in memory when `dataDir` is ':memory:'.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { schema, type Schema } from './schema';

export type Db = PgDatabase<PgQueryResultHKT, Schema>;

export interface DbLogger {
  error(obj: Record<string, unknown>, msg: string): void;
  info?(obj: Record<string, unknown>, msg: string): void;
}

export interface DatabaseOptions {
  /** Pooled connection string. Unset => embedded PGlite. */
  databaseUrl?: string;
  /** Maximum pool size (default 10). */
  poolMax?: number;
  /** PGlite data directory (default `.data/pglite`); ':memory:' keeps everything in RAM. */
  dataDir?: string;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  logger?: DbLogger;
}

export interface DatabaseHandle {
  db: Db;
  kind: 'postgres' | 'pglite';
  /** Applies the SQL migrations found in `folder` (used by runMigrations). */
  applyMigrations(folder: string): Promise<void>;
  /** Graceful shutdown: drains the pool / closes PGlite. Safe to call twice. */
  close(): Promise<void>;
}

export const DEFAULT_POOL_MAX = 10;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_DATA_DIR = path.join('.data', 'pglite');

/**
 * Builds the node-postgres pool configuration without connecting. SSL is derived from the URL `sslmode`:
 * `disable` -> off; `no-verify` -> encrypted but unverified; require/verify-ca/verify-full/prefer -> verified TLS;
 * absent -> left to node-postgres (off). `sslmode`/`channel_binding` are removed from the string because node-postgres
 * would otherwise let the URL override the explicit `ssl` setting.
 */
export function buildPoolConfig(
  url: string,
  options: Pick<DatabaseOptions, 'poolMax' | 'idleTimeoutMillis' | 'connectionTimeoutMillis'> = {},
): pg.PoolConfig {
  const parsed = new URL(url);
  const sslmode = parsed.searchParams.get('sslmode');
  parsed.searchParams.delete('sslmode');
  parsed.searchParams.delete('channel_binding');
  const config: pg.PoolConfig = {
    connectionString: parsed.toString(),
    max: options.poolMax ?? DEFAULT_POOL_MAX,
    idleTimeoutMillis: options.idleTimeoutMillis ?? DEFAULT_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
  };
  if (sslmode === 'disable') config.ssl = false;
  else if (sslmode === 'no-verify') config.ssl = { rejectUnauthorized: false };
  else if (sslmode) config.ssl = { rejectUnauthorized: true };
  return config;
}

const noopLogger: DbLogger = { error: () => undefined };

/** Creates the pool and wires an 'error' handler: an idle client dying (Neon scale-to-zero, network) must log, never crash. */
export function createPool(url: string, options: DatabaseOptions = {}): pg.Pool {
  const pool = new pg.Pool(buildPoolConfig(url, options));
  const logger = options.logger ?? noopLogger;
  pool.on('error', err => logger.error({ err: err.message }, 'idle postgres client error'));
  return pool;
}

export async function createDatabase(options: DatabaseOptions = {}): Promise<DatabaseHandle> {
  if (options.databaseUrl) {
    const pool = createPool(options.databaseUrl, options);
    const db = drizzlePg(pool, { schema });
    let closed = false;
    return {
      db,
      kind: 'postgres',
      async applyMigrations(folder) {
        const { migrate } = await import('drizzle-orm/node-postgres/migrator');
        await migrate(db, { migrationsFolder: folder });
      },
      async close() {
        if (closed) return;
        closed = true;
        await pool.end();
      },
    };
  }

  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  const inMemory = dataDir === ':memory:';
  if (!inMemory) mkdirSync(dataDir, { recursive: true });
  const client = new PGlite(inMemory ? undefined : dataDir);
  await client.waitReady;
  const db = drizzlePglite(client, { schema });
  let closed = false;
  return {
    db,
    kind: 'pglite',
    async applyMigrations(folder) {
      const { migrate } = await import('drizzle-orm/pglite/migrator');
      await migrate(db, { migrationsFolder: folder });
    },
    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    },
  };
}
