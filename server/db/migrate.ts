/**
 * Applies SQL migrations from ./drizzle. Drizzle records applied migrations in `drizzle.__drizzle_migrations`, so re-running is a no-op.
 *
 * CLI (`npm run db:migrate`): uses DIRECT_URL (non-pooled; PgBouncer transaction mode is unsuitable for DDL) || DATABASE_URL,
 * and falls back to the local PGlite directory when neither is set.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type DatabaseHandle } from './client';

export const MIGRATIONS_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'drizzle');

export async function runMigrations(handle: DatabaseHandle, folder: string = MIGRATIONS_FOLDER): Promise<void> {
  await handle.applyMigrations(folder);
}

async function main(): Promise<void> {
  const url = process.env.DIRECT_URL?.trim() || process.env.DATABASE_URL?.trim() || undefined;
  const handle = await createDatabase({
    databaseUrl: url,
    poolMax: 1,
    dataDir: process.env.ARCWISE_PGLITE_DIR || undefined,
    logger: { error: (obj, msg) => console.error(msg, obj) },
  });
  try {
    await runMigrations(handle);
    console.log(`Migrations applied (${handle.kind}${url ? '' : ', local PGlite'}).`);
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('Migration failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
