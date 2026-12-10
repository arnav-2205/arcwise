# Contributing to Arcwise

## Setup

Requirements: Node 22 or newer, git, npm.

```bash
npm install
npm run dev          # embedded mode: PGlite + in-process queue, http://localhost:3000
```

No environment variables are needed for local work. Copy `.env.example` to `.env` only when you want a model, GitHub
OAuth, Postgres or Redis. Tests never call real providers or services.

Do not use the `Dockerfile` or `docker-compose.yml`: they are legacy, untested files from the earlier version and are not
part of the supported setup.

## Scripts

| Script                                    | Purpose                                                            |
| ----------------------------------------- | ------------------------------------------------------------------ |
| `npm run dev`                             | Web process with watch mode (embedded mode without env)            |
| `npm run dev:web`, `npm run dev:worker`   | Web and worker separately (needs `DATABASE_URL` and `REDIS_URL`)   |
| `npm run build`                           | Next.js production build                                           |
| `npm test`                                | All Vitest suites once                                             |
| `npm run test:watch`                      | Vitest in watch mode                                               |
| `npm run test:coverage`                   | Vitest with V8 coverage (`server/**` and `lib/**`)                 |
| `npm run typecheck`                       | `tsc --noEmit`                                                     |
| `npm run lint`                            | ESLint (flat config in `eslint.config.mjs`)                        |
| `npm run format` / `npm run format:check` | Prettier write / check                                             |
| `npm run db:generate`                     | Generate a migration from `server/db/schema.ts`                    |
| `npm run db:migrate`                      | Apply migrations                                                   |
| `npm run db:migrate:legacy`               | Import the old JSON store                                          |
| `npm run pricing:check`                   | Report stale or unverified price entries (exits 1 while any exist) |
| `npm run audit:deps`                      | `npm audit` for production dependencies, high and above            |

## Tests

```bash
npx vitest run                          # everything (55 files, 1,221 tests: 1,212 pass, 9 skip on Windows without Redis)
npx vitest run tests/security           # rules, redaction, hardening
npx vitest run tests/integration        # real app over in-memory PGlite and the in-process queue
npx vitest run tests/db                 # repositories on PGlite
```

Skipped by design: 7 BullMQ contract tests in `tests/queue/contract.test.ts` that need a live Redis
(`TEST_REDIS_URL=redis://localhost:6379 npx vitest run tests/queue/contract.test.ts`; **this flushes that Redis database**),
and 2 symlink tests that skip when the OS refuses to create symlinks (Windows without privilege).

Test layout: `tests/<area>/` mirrors `server/` (`analysis`, `api`, `cost`, `db`, `evaluation`, `foundation`, `queue`,
`security`, `ui`, `integration`). Shared fakes live in `tests/support/` (`fakeAuthStore.ts`, `fakeJobStore.ts`, `testDb.ts`).
Tests must not use the network, real models or real sleeps; inject `fetch`, `Llm`, clocks and callers instead.

## Code style

- TypeScript everywhere, ES modules, Node 22.
- Prettier: print width 140, single quotes, trailing commas, semicolons, `arrowParens: avoid`, LF (`.prettierrc.json`). Markdown is excluded from Prettier by `.prettierignore`.
- ESLint must be clean.
- Validate every request with zod in `server/api/schemas.ts` and `validate()`; throw `AppError` helpers from `server/http/errors.ts`, never raw messages.
- Every database read or write of user data filters by the owner's id; return "not found" for other users' resources.
- Anything that can reach a model goes through `redactForLlm` and inside `<repository>` tags; nothing reaches a model without the per-analysis consent.
- Write user-facing numbers with their evidence label (estimated, measured, validated, inconclusive, failed). Never "verified" or "proven" for an estimate.

## How to add a security rule

1. Create the rule in `server/security/rules/<name>.ts` with `perFileRule({ id: 'ARC-SEC-0NN', slug: 'my-rule', ... })` (see `server/security/rules/sql.ts`). Decide `kind`: `confirmed` only if the code alone proves the pattern, otherwise `potential`. Give it a CWE and a remediation.
2. Register it in `SECURITY_RULES` in `server/security/rules/index.ts` (id order).
3. Add fixtures under `fixtures/security/<slug>/`:
   - `positive/` files that must produce findings, `negative/` files that must not (at least 2 of each; the coverage test enforces this);
   - `expected.json` with `ruleId`, `slug`, `positive` (per file: `line`, `kind`, `severity` of each finding) and `negative` (file names).
     Derive expected lines from the fixture text, not from engine output. Use random strings for key-shaped literals, never real credentials.
4. Run `npx vitest run tests/security`. `tests/security/rules/fixtures.test.ts` checks every positive file yields exactly the listed findings and every negative file none.
5. If the rule changes what the sample projects report, update `fixtures/<sample>/expected.json` and check `tests/fixtures.test.ts`.

## How to add or update a price

1. Edit `server/engine/tokenwise/pricing.json`. Each entry needs `id`, `aliases`, `provider`, `currency` (`USD`), `inputPerMTok`, `outputPerMTok`, optional cache/batch prices, `effectiveDate`, `source` (a URL) and `verification`.
2. Use `verification: "official-fetched"` with `verifiedAt` **only** if you read the price on the provider's page that day; otherwise `"unverified"` without `verifiedAt`.
3. The zod schema in `server/engine/tokenwise/pricing.ts` rejects unknown keys, duplicate ids or alias collisions, cached prices above input prices and unknown `cheaperAlternative` targets.
4. Run `npx vitest run tests/cost` and `npm run pricing:check`.

## How to change the database schema

1. Edit `server/db/schema.ts`; comment each new index with the query it serves.
2. `npm run db:generate` to write a new SQL file in `drizzle/` (and `drizzle/meta/`). Review the SQL.
3. Keep changes backward compatible with the previous release (add nullable columns, backfill, tighten later). There are no down migrations.
4. Update the repositories in `server/db/repositories/` and the tests in `tests/db/`.
5. `npx vitest run tests/db tests/integration` (applies the migration to PGlite).
6. Update `docs/DATABASE_SCHEMA.md`.

## Pull request checklist

- [ ] `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm test` pass locally.
- [ ] New behaviour has tests; security-relevant behaviour has a test that fails without the fix.
- [ ] No secrets, real keys or personal data in code, fixtures or logs.
- [ ] Request bodies validated with zod; errors use `AppError`; ownership checked in SQL.
- [ ] No new path sends repository content to a model without consent and redaction.
- [ ] User-facing numbers carry the right evidence label.
- [ ] Schema changes include the generated migration and are backward compatible.
- [ ] Docs updated (`docs/` and `CHANGELOG.md`); claims in docs are backed by a command or test you ran.
- [ ] Nothing that needs credentials is described as verified unless it was run.
