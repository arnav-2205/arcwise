# A2-database: PostgreSQL (Neon) persistence layer

Status lines

- Schema validated: yes (19 tables created from the generated migration on PGlite; constraints, cascades and indexes exercised by tests)
- Migrations generated: yes (`drizzle/0000_init.sql`, via `drizzle-kit generate`)
- Migrations applied to PGlite: yes (in-memory in every test; and the real CLI `npx tsx server/db/migrate.ts` was run twice against an on-disk PGlite directory: both runs succeeded)
- Applied to Neon: PENDING (no connection string)
- Live Neon integration tests: PENDING
- Routes, `pipeline.ts`, `auth.ts`, `store.ts` and `jobs.ts` are NOT rewired (lead's job). This is a complete, tested data layer only.

## Design decisions

- **Drizzle ORM, one schema, two drivers.** `server/db/schema.ts` is the single source of truth. Runtime is node-postgres `Pool` when a URL is given (Neon pooled URL), otherwise `@electric-sql/pglite`. Both are typed as `PgDatabase<PgQueryResultHKT, Schema>` (`Db`), so repositories are driver-agnostic.
- **PgBouncer (transaction mode) safe.** No session state, no `LISTEN/NOTIFY`, no advisory locks, no `SELECT ... FOR UPDATE` at runtime, no named prepared statements (node-postgres only uses unnamed ones unless `name` is set). Migrations use `DIRECT_URL` (non-pooled).
- **Ownership is inside the SQL.** Every user-owned read/write filters on `user_id` (directly or by joining `analyses.user_id`). Inserts that reference a parent (feedback -> repository, usage import -> analysis, experiment -> recommendation) resolve the parent id with a subquery that carries the owner filter; a foreign id yields NULL, the NOT NULL violation (23502) is caught and reported as null/false. Another user's id never produces an error that confirms existence. One exception, documented: `graphSummary` first checks ownership with a query and then reads aggregates by analysis id (ownership of an analysis row is immutable, so this is not racy, but it is two statements).
- **Millisecond timestamps by design.** Application code always supplies `created_at` (JS `Date`, ms precision) for analyses so the keyset cursor (`base64url({t: ISO, i: id})`, row-value comparison `(created_at, id) < ($t, $i)`) round-trips exactly. Rows inserted by raw SQL with `now()` (microseconds) could break exact cursor round-tripping; the repositories never do that.
- **Jobs are conditional UPDATEs.** Each `JobStateStore` transition is one `UPDATE ... WHERE id = $1 AND status = <expected> RETURNING`. The job store takes an injectable clock (used for `started_at`, `heartbeat_at`, stale cutoffs), so tests need no sleeping. `requeueStale` uses `staleAfterMs` from the options (default 30 s).
- **One transaction for results.** `saveAnalysisResults` compresses source with gzip OUTSIDE the transaction, then in one transaction: owner-checked UPDATE of the analysis row, delete of the previous attempt's children (retry-safe), chunked multi-row inserts. Any failure rolls everything back, including the analysis row update.
- **Chunking.** `chunkRows(rows, columns)` keeps every INSERT at or below 20,000 bind parameters (limit is 65,535).
- **Source storage caps.** Defaults: 256 KiB per file, 20 MiB per analysis (uncompressed bytes, input order). Files over a cap keep their row but have no `source_contents` row; `SaveStats.contentSkipped` reports it. Callers must pass already-redacted source.
- **Privacy.** `evaluation_samples` has numeric columns only (a test asserts the exact column list). `provider_keys` stores the sealed blob and `last4` only. `prompts.text_redacted` must be redacted by the caller.
- **Enums.** `pgEnum` for the closed sets named in the brief; plain `text` for open sets (severity, layer, language, certainty, rec kind) so engine vocabularies can grow without a migration. Severity ordering is done with a `CASE` expression.
- **Email.** Stored lowercase; the schema has a CHECK (`email = lower(email)`) in addition to the repository normalisation. `users` also has the required `email IS NOT NULL OR github_id IS NOT NULL` CHECK.
- **Verified-savings ledger** is `experiments.verifiedSavingsLedger(userId)`: a SELECT over `evaluation_experiments WHERE decision = 'validated'`. No table.

## Files

| File | Responsibility |
|---|---|
| `server/db/schema.ts` | All 19 tables, enums, indexes (each commented with the query it serves) |
| `server/db/client.ts` | `createDatabase`, `buildPoolConfig` (pure, SSL from `sslmode`), `createPool` (error handler), `Db`, `DatabaseHandle` |
| `server/db/migrate.ts` | `runMigrations(handle)`, `MIGRATIONS_FOLDER`, CLI (`npm run db:migrate`) |
| `server/db/index.ts` | `createDataLayer(handle, options)`, `openDataLayer(options)`, re-exports |
| `server/db/types.ts` | Input/output types of the persistence API (local to this layer) |
| `server/db/errors.ts` | `DbError` with code `EMAIL_TAKEN` / `NOT_FOUND` / `INVALID_CURSOR` |
| `server/db/util.ts` | `chunkRows`, `pgErrorCode`, `isUniqueViolation`, `uuidv5` |
| `server/db/repositories/authStore.ts` | `AuthStore` contract implementation + `deleteExpiredSessions` |
| `server/db/repositories/analyses.ts` | repositories (git repos), create/idempotency, get, keyset list, delete, `saveAnalysisResults` |
| `server/db/repositories/readers.ts` | files, file detail (+content), edges, findings, call sites, prompts, recommendations, graph summary |
| `server/db/repositories/userData.ts` | settings, finding feedback, provider keys, usage imports |
| `server/db/repositories/experiments.ts` | experiments, samples, ledger |
| `server/db/repositories/jobs.ts` | `JobStateStore` contract implementation |
| `drizzle.config.ts`, `drizzle/` | drizzle-kit config and the generated SQL migration + metadata |
| `scripts/migrate-json-to-db.ts` | legacy JSON importer (`npm run db:migrate:legacy`) |
| `tests/db/*.test.ts`, `tests/support/testDb.ts` | PGlite-backed tests and fixtures |

## Public API (short examples)

```ts
import { createDatabase, createDataLayer, runMigrations } from './server/db';

const handle = await createDatabase({
  databaseUrl: process.env.DATABASE_URL, // pooled Neon URL; omit for local PGlite
  poolMax: 10,
  dataDir: '.data/pglite', // ':memory:' for tests
  logger: pinoLogger, // { error(obj, msg) }
});
await runMigrations(handle); // or `npm run db:migrate`
const data = createDataLayer(handle, { clock: () => new Date() });

// Auth (AuthStore contract)
const user = await data.auth.createUser({ email: 'a@b.co', name: 'A', passwordHash }); // throws DbError code EMAIL_TAKEN
await data.auth.createSession({ tokenHash: sha256(token), userId: user.id, expiresAt, userAgent });
const found = await data.auth.findSession(sha256(token)); // null when unknown or expired

// Analyses
const { analysis, created } = await data.analyses.create({
  userId, repository: { source: 'github', owner: 'acme', name: 'api' }, branch: 'main', idempotencyKey: 'req-123',
});
const stats = await data.analyses.saveAnalysisResults(analysis.id, userId, { files, edges, findings, prompts, callSites, recommendations, overview });
const page = await data.analyses.listForUser(userId, { limit: 25, cursor, status: 'completed' }); // { items, nextCursor }

// Readers
await data.readers.listFindings(userId, analysisId, { severity: 'high', limit: 50, offset: 0 }); // { items, total }, sorted by severity
await data.readers.getFile(userId, analysisId, 'src/a.ts'); // symbols + decompressed redacted source

// Jobs (JobStateStore contract)
const job = await data.jobs.claim(analysisId, workerId); // null if not queued
await data.jobs.requestCancel(analysisId, userId); // queued -> cancelled now; running -> flag
```

Pagination styles: analyses use a keyset cursor; files and edges use an opaque keyset cursor (path / id); findings use limit/offset plus `total` (sorted by a computed severity rank, so a plain keyset is not possible without a stored rank).

## Legacy importer

```
npm run db:migrate:legacy -- --dry-run --data-dir .data
npm run db:migrate:legacy -- --data-dir .data
npm run db:migrate:legacy -- --data-dir .data --trust-legacy-validated   # optional, see below
```

- Reads `users.json`, `settings.json`, `feedback.json`, `keys.json`, `analyses/*.json`, `sources/*.json`. Never modifies them (a test hashes the directory before and after).
- Ids are `uuidv5` of the legacy id under a fixed namespace; inserts are `ON CONFLICT DO NOTHING`; the whole import is one transaction. Reruns insert nothing.
- `--dry-run` builds the plan from files and prints planned counts; it opens no database.
- Mapping decisions you should know about:
  - Status `done` -> `completed`; `failed` stays; legacy `queued`/`running` -> `failed` (the old store already marked them failed on restart).
  - Users: `gh:<n>` -> `github_id = <n>`; guests and other email-less users get `github_id = legacy:<legacy id>` (no invented email); users referenced by data but missing from `users.json` become placeholders. Legacy GitHub access tokens are NOT imported.
  - Findings: `ruleId` or `ARC-LEGACY-<rule>`; fingerprint = legacy finding id (so legacy feedback still lines up), or a sha1 of rule/file/line/evidence when the id is absent.
  - Legacy edges carry no specifier; the target path is stored as the specifier. `is_test` is derived from the path. `parser` defaults to `heuristic`.
  - Validations -> experiments. The legacy gate was a fixed-threshold check, not a non-inferiority test, so by default `passed: true` is imported as `inconclusive` (reason says why; `details.legacyPassed` keeps the original verdict) and `passed: false` as `failed`. `--trust-legacy-validated` maps a pass to `validated`. This is a judgement call for the lead to confirm. Example inputs/outputs from legacy validations are dropped (scores only).
  - Legacy prompt text and source are passed through `redactSecrets` (imported from `server/engine/risk/rules`, owned by another engineer; if that export moves, change one import or pass `redact`).
  - `feedback.json` and `keys.json` are keyed by repository string, not user. They are imported only when exactly one user owns analyses of that repository; otherwise skipped and reported (copying a sealed key to a different user would hand over someone else's credential). Imported keys get `last4 = '----'` because the importer never decrypts. Per-analysis `feedback` maps are owner-specific and always imported.
  - Ledger entries have no table (the ledger is derived); entries without a matching validation are reported in notes.
- Verified on the real local `.data` (8 users, 12 analyses, 543 files, 1,048 edges, 286 findings): the dry run, a real import into on-disk PGlite, and a second run (0 inserted, all "existing") behaved as described; two files that are not legacy analyses were skipped and reported.

## Commands and REAL results

Run from the worktree (Windows, Node 22):

```
npx drizzle-kit generate --name init      # wrote drizzle/0000_init.sql (19 tables)
npx tsc --noEmit                          # clean (no output) 
npx eslint server/db scripts/migrate-json-to-db.ts tests/db tests/support drizzle.config.ts   # clean
npx prettier --check server/db scripts/migrate-json-to-db.ts tests/db tests/support drizzle.config.ts   # clean
npx vitest run tests/db                   # 6 files, 57 tests passed
npx vitest run                            # 10 files, 122 tests passed (65 pre-existing + 57 new)
```

Test files: `schema.test.ts` (12), `analyses.test.ts` (16), `jobs.test.ts` (9), `auth.test.ts` (6), `userData.test.ts` (6), `legacyImport.test.ts` (8). Each PGlite instance takes about 2 s to start, so the db suite takes ~45 s of test time (about 13 s wall clock, files run in parallel).

## Neon: what the user runs once they have connection strings

```
# .env (never commit): pooled URL for the app, direct URL for migrations
DATABASE_URL="postgresql://USER:PASSWORD@ep-xxxx-pooler.REGION.aws.neon.tech/DB?sslmode=require"
DIRECT_URL="postgresql://USER:PASSWORD@ep-xxxx.REGION.aws.neon.tech/DB?sslmode=require"

npm run db:migrate                 # uses DIRECT_URL, falls back to DATABASE_URL
npm run db:migrate:legacy -- --dry-run
npm run db:migrate:legacy          # optional: import old .data/ JSON into Neon
```

A live Neon test run needs a small harness (not written: nothing to run it against): point `createDatabase({ databaseUrl })` at a scratch Neon branch, run `runMigrations`, and execute the same suites. The 20-way claim race in particular should be re-run there (see limitations).

## Limitations and honest caveats

- **PGlite is single-connection.** The "20 concurrent claims -> exactly 1 winner" test passes, but PGlite serialises statements, so it proves the conditional-UPDATE semantics, not multi-connection row-lock behaviour. The same statement is safe on real Postgres (a second UPDATE waits for the first, re-evaluates `status = 'queued'`, and matches nothing), but that is reasoning, not a measurement. PENDING on Neon.
- Pool construction is unit-tested without connecting (config, SSL derivation, error handler, graceful close). Actual TLS handshakes, PgBouncer behaviour and the `drizzle-orm/node-postgres/migrator` path against a server are unverified.
- 65,535-parameter limit: the writer is tested with 12,000 edges (108,000 parameters if unchunked) on PGlite, and `chunkRows` has a unit test; PGlite itself may not enforce the wire-protocol limit, so the unit test on chunk sizes is the real guard.
- `saveAnalysisResults` fails loudly on duplicate finding fingerprints within one analysis (unique constraint). The pipeline must supply unique fingerprints.
- Re-saving results deletes the previous attempt's call sites, which cascades to recommendations and their experiments. That is intended for a retried job, but do not call it on an analysis that already has user-run experiments.
- Findings pagination is offset-based (stable order by severity rank, path, line, id). Fine at the sizes involved; not suitable for very deep paging.
- `analyses.stages` and result documents are `jsonb typed as unknown`; shape validation belongs to the callers.
- `user_settings.fx_as_of` is a `date`; the importer truncates legacy strings to `YYYY-MM-DD`.
- The empty `repositories` row left after deleting the last analysis of a repo is kept (it holds feedback keyed to the repository).

## Blockers / requests for the lead

- No blockers.
- Not edited per rules, but needed at integration: the lead must apply migrations at startup/deploy (`runMigrations` or `npm run db:migrate`), wire `createDataLayer` into routes/pipeline/jobs, and replace `store.ts` / `users.json` usage in `auth.ts` with `data.auth`, `data.userData`, `data.analyses`.
- The worktree started on the old commit and lacked the lead's contracts; `upgrade/engineering-v2` was merged first (a merge commit, as the coordinator asked).
- Contract change wish (optional): `JobRecord` has no `repositoryId`/`branch`; workers will call `analyses.getForUser` for that. `AuthStore.upsertGithubUser` takes `login` but `users` has no login column, so `login` is used as the display name fallback only.
- Dependency note: `uuid` is not installed, so `uuidv5` is implemented locally in `server/db/util.ts` (RFC 4122, sha1).
