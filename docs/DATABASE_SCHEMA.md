# Database schema

Source of truth: `server/db/schema.ts` (Drizzle). The generated migration is `drizzle/0000_init.sql`.

## Status

| Item                         | Status                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Schema validated             | **Yes**: 19 tables created from the generated migration; constraints, cascades and indexes exercised by `tests/db/`              |
| Migrations generated         | **Yes**: `drizzle/0000_init.sql` via `drizzle-kit generate`                                                                      |
| Migrations applied to PGlite | **Yes**: in memory in every DB and integration test, and on disk with `npx tsx server/db/migrate.ts` (twice; second run a no-op) |
| Applied to Neon              | **NOT DONE** (no connection string was available)                                                                                |
| Live Neon integration tests  | **NOT DONE**                                                                                                                     |

Counts recomputed from `drizzle/0000_init.sql` for this document: 19 `CREATE TABLE`, 24 `CREATE INDEX` / `CREATE UNIQUE INDEX`,
plus 3 named unique constraints (`users_email_unique`, `users_github_id_unique`, `sessions_token_hash_unique`) and the
primary keys.

## 1. Design principles

- **One schema, two drivers.** node-postgres `Pool` when `DATABASE_URL` is set; `@electric-sql/pglite` (PostgreSQL compiled to WebAssembly) otherwise. Both are typed as the same Drizzle `Db`, so repositories do not know which driver they use (`server/db/client.ts`).
- **Ownership inside the SQL.** Every user-owned read or write filters on `user_id` directly or through `analyses.user_id`. Inserts that reference a parent resolve the parent id with an owner-filtered subquery: a foreign id becomes `NULL`, the `NOT NULL` violation is caught and reported as "not found". Another user's id never yields an error that confirms it exists.
- **The analysis row is the job record.** No separate jobs table: `analyses.status`, `attempts`, `seq`, `stages`, `cancel_requested`, `heartbeat_at`, `worker_id` hold job state, changed only by conditional `UPDATE ... WHERE status = <expected> RETURNING` (`server/db/repositories/jobs.ts`).
- **Closed sets are enums, open sets are text.** `pgEnum` for statuses, kinds and providers; plain `text` for severity, layer, language, certainty and recommendation kind so engine vocabularies can grow without a migration.
- **Privacy by column choice.** `evaluation_samples` has numeric columns only (a test asserts the exact column list). `provider_keys` stores a sealed blob and `last4`. `prompts.text_redacted` and `source_contents` hold already-redacted text.
- **PgBouncer-safe at runtime.** No session state, `LISTEN/NOTIFY`, advisory locks, `SELECT ... FOR UPDATE` or named prepared statements.

## 2. Tables

UUID primary keys (`defaultRandom()`) unless stated. Timestamps are `timestamptz`. "Cascade" means `ON DELETE CASCADE`.

### Identity and access

| Table           | Columns                                                                                                                                         | Notes                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `users`         | `id`, `email` (unique), `name`, `password_hash`, `github_id` (unique), `avatar_url`, `created_at`                                               | CHECK `email IS NOT NULL OR github_id IS NOT NULL`; CHECK `email = lower(email)`. Guests use `github_id = guest:<hex>` |
| `sessions`      | `id`, `user_id` → users (cascade), `token_hash` (unique), `expires_at`, `created_at`, `last_seen_at`, `user_agent`                              | Only `sha256(token)` is stored                                                                                         |
| `user_settings` | `user_id` (PK, → users, cascade), `currency`, `fx_rate`, `fx_as_of` (date), `default_delta`                                                     | One row per user                                                                                                       |
| `provider_keys` | `id`, `user_id` → users (cascade), `provider` (enum `openai`/`anthropic`), `sealed` (jsonb), `last4`, `created_at`                              | AES-256-GCM envelope (`server/engine/gate/crypto.ts`)                                                                  |
| `audit_events`  | `id` (bigserial), `user_id` → users (set null), `event_type`, `resource_type`, `resource_id`, `request_id`, `ip_hash`, `metadata`, `created_at` | `ip_hash` is an HMAC truncated to 16 hex characters                                                                    |

### Repositories and analyses

| Table          | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repositories` | `id`, `user_id` → users (cascade), `source` (enum `github`/`sample`), `owner`, `name`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `analyses`     | identity: `id`, `user_id` → users (cascade), `repository_id` → repositories (cascade), `branch`, `commit_sha`, `idempotency_key`, `created_at`. Job state: `status` (enum `queued`/`running`/`completed`/`failed`/`cancelled`), `attempts`, `seq`, `stages` (jsonb), `cancel_requested`, `error_code`, `error_message`, `worker_id`, `started_at`, `heartbeat_at`, `finished_at`. Results (jsonb): `overview`, `graph_metrics`, `flows`, `warnings`, `llm_usage` (also holds the consent flag `consentSendToLlm`), `pricing_snapshot`, `changes` |

### Code structure

| Table              | Columns                                                                                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source_files`     | `id`, `analysis_id` → analyses (cascade), `path`, `language`, `parser`, `loc`, `content_hash`, `layer`, `summary`, `plain`, `summary_source`, `side_effects` (text[]), `in_cycle`, `is_test`, `parse_errors`, `skipped` |
| `source_contents`  | `file_id` (PK, → source_files, cascade), `content_gz` (bytea, gzip), `size_bytes`. Default caps: 256 KiB per file, 20 MiB per analysis; files over a cap keep their `source_files` row without content                  |
| `code_symbols`     | `id`, `file_id` → source_files (cascade), `name`, `kind`, `start_line`, `end_line`, `is_async`, `is_exported`, `parent`                                                                                                 |
| `dependency_edges` | `id`, `analysis_id` → analyses (cascade), `from_file_id` → source_files (cascade), `to_file_id` (nullable, cascade), `specifier`, `kind`, `certainty`, `external_package`, `type_only`, `line`                          |

### Findings

| Table              | Columns                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `findings`         | `id`, `analysis_id` → analyses (cascade), `file_id` → source_files (set null), `file_path`, `rule_id`, `rule_slug`, `title`, `severity`, `confidence`, `kind` (enum `confirmed`/`potential`), `category`, `source` (enum `rule`/`llm`), `start_line`, `end_line`, `evidence` (text[]), `why`, `remediation`, `cwe`, `fix`, `note`, `fingerprint` |
| `finding_feedback` | PK (`user_id`, `repository_id`, `fingerprint`), `status` (enum `accepted`/`false_positive`/`fixed`), `updated_at`. Keyed by repository, so feedback survives re-analysis                                                                                                                                                                         |

### LLM cost

| Table             | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `llm_call_sites`  | `id`, `analysis_id` → analyses (cascade), location (`file_path`, `fn`, `start_line`, `end_line`), call facts (`provider`, `api`, `model`, `model_resolved`, `in_loop`, `max_tokens`, `streaming`, `tools`, `has_timeout`, `has_retry`), cost (`input_tokens`, `output_tokens`, `output_tokens_source`, `calls_per_month`, `calls_source`, `cost_basis` enum `estimated`/`measured`, `monthly_cost_usd`), `flags`, `quality`, `prompt_id` → prompts (set null) |
| `prompts`         | `id`, `analysis_id` → analyses (cascade), `name`, `file_path`, `line`, `text_redacted`, `tokens`, `static`, `source`                                                                                                                                                                                                                                                                                                                                          |
| `recommendations` | `id`, `analysis_id` → analyses (cascade), `call_site_id` → llm_call_sites (cascade), `kind`, `title`, `detail`, `saving_low`, `saving_high`, `assumptions` (jsonb, also the explanation), `quality_risk`, `confidence`, `status` (enum `estimated`/`testing`/`validated`/`inconclusive`/`failed`), `change`, `candidate`, `replayable`                                                                                                                        |
| `usage_imports`   | `id`, `analysis_id` → analyses (cascade), `name`, `format`, `rows`, `imported_at`                                                                                                                                                                                                                                                                                                                                                                             |

### Quality gate

| Table                    | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evaluation_experiments` | `id`, `recommendation_id` → recommendations (cascade), `user_id` → users (cascade), `status` (enum `queued`/`running`/`completed`/`failed`), `inputs_source`, `n_submitted`, `config`, result (`decision` enum `validated`/`inconclusive`/`failed`, `reason`, `method`, `n_usable`, `min_n`, `mean_diff`, `ci_low`, `ci_high`, `delta_margin`, `alpha`, `seed`, `baseline_mean`, `candidate_mean`), `latency`, `cost`, `details` (redacted, truncated examples and the legacy report), `error_message`, `created_at`, `finished_at` |
| `evaluation_samples`     | PK (`experiment_id` → evaluation_experiments cascade, `idx`), `baseline_score`, `candidate_score`, `baseline_latency_ms`, `candidate_latency_ms`, `baseline_cost_usd`, `candidate_cost_usd`. Numbers only, never input text                                                                                                                                                                                                                                                                                                         |

The "verified savings ledger" has no table: it is a `SELECT` over `evaluation_experiments WHERE decision = 'validated'`
(`server/db/repositories/experiments.ts`).

## 3. Entity relationships

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o| user_settings : has
  users ||--o{ provider_keys : owns
  users ||--o{ audit_events : "subject of"
  users ||--o{ repositories : owns
  users ||--o{ analyses : owns
  users ||--o{ finding_feedback : gives
  users ||--o{ evaluation_experiments : runs
  repositories ||--o{ analyses : "analysed by"
  repositories ||--o{ finding_feedback : "scoped to"
  analyses ||--o{ source_files : contains
  analyses ||--o{ dependency_edges : contains
  analyses ||--o{ findings : contains
  analyses ||--o{ llm_call_sites : contains
  analyses ||--o{ prompts : contains
  analyses ||--o{ recommendations : contains
  analyses ||--o{ usage_imports : contains
  source_files ||--o| source_contents : "stored as"
  source_files ||--o{ code_symbols : declares
  source_files ||--o{ dependency_edges : "imports from"
  source_files ||--o{ findings : "located in"
  prompts ||--o{ llm_call_sites : "used by"
  llm_call_sites ||--o{ recommendations : "improved by"
  recommendations ||--o{ evaluation_experiments : "tested by"
  evaluation_experiments ||--o{ evaluation_samples : records
```

Deleting an analysis cascades to all of its files, contents, symbols, edges, findings, call sites, prompts,
recommendations, experiments and samples. The `repositories` row stays (it holds finding feedback).

## 4. Indexes and the queries they serve

Each index is commented in `server/db/schema.ts` with its query.

| Index                                    | Columns                                                     | Query served                                                          |
| ---------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- |
| `sessions_user_idx`                      | `sessions(user_id)`                                         | revoke all sessions of a user                                         |
| `sessions_expires_idx`                   | `sessions(expires_at)`                                      | delete expired sessions                                               |
| `repositories_user_source_owner_name_uq` | unique `(user_id, source, owner, name)`                     | upsert a repository; lookups by user                                  |
| `analyses_user_idempotency_uq`           | unique `(user_id, idempotency_key)` WHERE key IS NOT NULL   | idempotent create (`ON CONFLICT DO NOTHING`)                          |
| `analyses_user_created_idx`              | `(user_id, created_at DESC, id DESC)`                       | the user's analysis list with keyset `(created_at, id) < ($t, $i)`    |
| `analyses_repo_created_idx`              | `(repository_id, created_at DESC)`                          | previous completed analysis of the same repository (change detection) |
| `analyses_active_idx`                    | `(status, heartbeat_at)` WHERE status IN (queued, running)  | stale-job recovery and `findQueued` (small partial index)             |
| `source_files_analysis_path_uq`          | unique `(analysis_id, path)`                                | file list (keyset on path) and file by path                           |
| `code_symbols_file_idx`                  | `(file_id)`                                                 | symbols of one file                                                   |
| `edges_analysis_from_idx`                | `(analysis_id, from_file_id)`                               | outgoing edges, fan-out                                               |
| `edges_analysis_to_idx`                  | `(analysis_id, to_file_id)`                                 | incoming edges, fan-in                                                |
| `edges_analysis_external_idx`            | `(analysis_id, external_package)` WHERE package IS NOT NULL | top external packages                                                 |
| `findings_analysis_fingerprint_uq`       | unique `(analysis_id, fingerprint)`                         | dedupe within an analysis; feedback join                              |
| `findings_analysis_severity_idx`         | `(analysis_id, severity)`                                   | findings list filtered by severity                                    |
| `call_sites_analysis_idx`                | `(analysis_id)`                                             | call sites of an analysis                                             |
| `prompts_analysis_idx`                   | `(analysis_id)`                                             | prompts of an analysis                                                |
| `recommendations_analysis_idx`           | `(analysis_id)`                                             | recommendations of an analysis                                        |
| `recommendations_call_site_idx`          | `(call_site_id)`                                            | recommendations of one call site                                      |
| `experiments_rec_created_idx`            | `(recommendation_id, created_at DESC)`                      | experiments of a recommendation                                       |
| `experiments_user_created_idx`           | `(user_id, created_at DESC)`                                | ledger and per-user experiment list                                   |
| `provider_keys_user_provider_uq`         | unique `(user_id, provider)`                                | save (upsert) and read a key                                          |
| `usage_imports_analysis_idx`             | `(analysis_id)`                                             | usage imports of an analysis                                          |
| `audit_user_created_idx`                 | `(user_id, created_at DESC)`                                | audit trail of a user                                                 |
| `audit_type_created_idx`                 | `(event_type, created_at DESC)`                             | audit events by type (security review)                                |

`finding_feedback` and `evaluation_samples` are served by their composite primary keys.

## 5. Pagination

- Analyses: keyset cursor `base64url({ t: ISO time, i: id })` compared as a row value `(created_at, id) < ($t, $i)`. Application code always supplies `created_at` with millisecond precision so the cursor round-trips exactly; rows inserted with raw `now()` (microseconds) could break that.
- Files and edges: opaque keyset cursor on path / id.
- Findings (repository function `listFindings`): limit/offset with `total`, ordered by a computed severity rank. Fine for the sizes involved, not for deep paging. No public route uses it yet.

## 6. Writing results

`saveAnalysisResults` (`server/db/repositories/analyses.ts`) compresses source with gzip outside the transaction, then in
**one transaction**: owner-checked update of the analysis row, delete of the previous attempt's child rows (so a retried job
does not duplicate rows), chunked multi-row inserts. `chunkRows` keeps each `INSERT` at or below 20,000 bind parameters
(PostgreSQL's limit is 65,535). Any failure rolls back everything.

Caveats from `docs/agent-notes/A2-database.md`: duplicate finding fingerprints within one analysis fail the whole save (the
pipeline dedupes first); re-saving deletes call sites, which cascades to recommendations and experiments, so it must not be
called on an analysis that already has user-run experiments.

## 7. Migrations

| Task                   | Command                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change the schema      | edit `server/db/schema.ts`                                                                                                                                      |
| Generate a migration   | `npm run db:generate` (drizzle-kit, reads `drizzle.config.ts`, writes `drizzle/`, no connection needed)                                                         |
| Apply migrations       | `npm run db:migrate` (`server/db/migrate.ts`): uses `DIRECT_URL`, else `DATABASE_URL`, else the local PGlite directory (`ARCWISE_PGLITE_DIR` or `.data/pglite`) |
| Apply at process start | always in PGlite mode; for Postgres only with `ARCWISE_MIGRATE_ON_START=1` (uses `DIRECT_URL`)                                                                  |

Drizzle records applied migrations in `drizzle.__drizzle_migrations`, so re-running is a no-op. Commit the generated SQL
and the `drizzle/meta/` files together with the schema change. There is no down-migration tooling; roll back by restoring
a backup or a Neon branch (see `docs/DEPLOYMENT.md`).

## 8. Neon notes

- **Two URLs.** `DATABASE_URL` is the **pooled** connection string (Neon's `-pooler` host, PgBouncer in transaction mode) used by the running app. `DIRECT_URL` is the **non-pooled** string used for migrations, because DDL and session-level features are unsafe through a transaction-mode pooler.
- **TLS.** `sslmode` in the URL is translated into the node-postgres `ssl` option (`require`/`verify-*` → verified TLS, `no-verify` → unverified, `disable` → off) and removed from the string so it cannot override the explicit setting (`buildPoolConfig` in `server/db/client.ts`).
- **Pool size.** `DB_POOL_MAX` (default 10) per process. Each web and worker process opens its own pool.
- **PgBouncer constraints respected by the code:** no `LISTEN/NOTIFY` (progress uses Redis pub/sub instead), no advisory locks, no `SELECT ... FOR UPDATE`, no named prepared statements, no session variables.
- **Unverified:** TLS handshake, PgBouncer behaviour and the node-postgres migrator path have not been run against a server. The 20-way concurrent claim test runs on PGlite, which is single-connection, so it proves the conditional-UPDATE logic, not row-lock behaviour under real concurrency.

## 9. Legacy data importer

`npm run db:migrate:legacy` runs `scripts/migrate-json-to-db.ts`, which imports the pre-upgrade JSON store
(`users.json`, `settings.json`, `feedback.json`, `keys.json`, `analyses/*.json`, `sources/*.json`) into the database.

```bash
npm run db:migrate:legacy -- --dry-run --data-dir .data   # prints planned counts, opens no database
npm run db:migrate:legacy -- --data-dir .data
npm run db:migrate:legacy -- --data-dir .data --trust-legacy-validated
```

- Never modifies the source files (a test hashes the directory before and after). One transaction; ids are `uuidv5` of the legacy id; inserts are `ON CONFLICT DO NOTHING`, so reruns insert nothing.
- Legacy `passed: true` validations import as **inconclusive** (original verdict kept in `details.legacyPassed`), because the old gate was a fixed bootstrap threshold, not a non-inferiority test (audit C-1). `--trust-legacy-validated` maps them to `validated` instead.
- Provider keys and repository-level feedback are imported only when exactly one user owns analyses of that repository; otherwise skipped and reported. Imported keys get `last4 = '----'` (the importer never decrypts).
- Prompt text and source are passed through `redactSecrets`. Legacy GitHub access tokens are not imported.
- Verified on a real local `.data` directory (8 users, 12 analyses, 543 files, 1,048 edges, 286 findings) into on-disk PGlite; a second run inserted nothing. Not run against Neon.
