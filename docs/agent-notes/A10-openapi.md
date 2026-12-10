# A10: OpenAPI document and API docs page

## What exists

| Endpoint | What |
| --- | --- |
| `GET /api/v1/openapi.json`, `GET /api/openapi.json` | OpenAPI 3.1 document (identical at both prefixes). Public. |
| `GET /api/v1/docs`, `GET /api/docs` | Swagger UI (swagger-ui-express 5 + swagger-ui-dist). Public. Assets under `<base>/docs/`. |

| File | Role |
| --- | --- |
| `server/api/openapi.ts` | `OPERATIONS` (one entry per route, written from the handler), `MOUNTS`, `openApiDocument()` (built once with `@asteasolutions/zod-to-openapi` 7, `OpenApiGeneratorV31`). |
| `server/api/docs.ts` | `docsRouter(base)`: the JSON route, the Swagger UI page, and its assets. |
| `server/api/schemas.ts` | Appended: mirrors of route-local request schemas, and response schemas. Existing schemas unchanged. |
| `server/routes/index.ts` | Two mount lines (`/api/v1`, `/api`), before the ops/API routers. |
| `tests/api/openapi.test.ts` | Structure, route parity, reachability, auth, response conformance, docs page, secrets. |

## Decisions

- **One source of truth for requests.** Params/query/body in the document are the zod objects the routes validate with.
  Seven schemas are declared locally inside `server/routes/api.ts` (and two in `server/authn/router.ts`), which this
  task could not edit. They are mirrored in `schemas.ts` (`ListAnalysesPageQuery`, `SourceQuery`, `FindingParams`,
  `RecommendationParams`, `ReportParams`, `CallSiteVolumeEditBody`, `AnalysisProviderKeyBody`, `ReplayEstimateBody`,
  `SignupBody`, `LoginBody`), and a test checks that the live routes reject and accept at the same boundaries.
  **Follow-up:** import them in the routes and delete the local copies; then drift is impossible by construction.
- **Responses are documented, not enforced.** Response schemas are plain zod in `schemas.ts`; the tests call real
  endpoints and validate the bodies against the generated JSON Schema (ajv), success and error alike.
- **Legacy `Analysis`.** Top-level fields are exact (from `lib/types.ts` and `services/assembler.ts`); nested items
  (nodes, findings, call sites, recommendations, validations, ledger) are loose objects whose descriptions list their
  fields. Nothing invented.
- **Both mounts are listed in full** (`/api/...` and `/api/v1/...`). `/api` operations are tagged "UI mount (/api)".
  The two real differences are spelled out per mount: `GET /analyses` (array + `X-Next-Cursor` vs `{ items, nextCursor }`,
  default limit 100 vs 25) and `GET /analyses/{id}/events` (legacy unnamed frames vs named `progress` frames).
- **Error statuses** come from the handler (`errors`) plus what the middleware in front implies: 400 for validated or
  JSON-body routes, 401 for signed-in routes, 403 for every POST/PUT/PATCH/DELETE (same-origin check), 413 for body
  routes, 429 for every /api route (general limiter) and POST /auth/*, and the SSE cap; 500 everywhere. 409/422 only
  where a handler or service really throws them.
- **Swagger UI under the app CSP.** The page only loads same-origin scripts. swagger-ui-express links assets
  relatively, so the page carries `<base href="<base>/docs/">` and works with and without a trailing slash.
  `serveFiles` (per-instance init script) is used, not the module-global `serve`.
- **No new dependencies.** `@asteasolutions/zod-to-openapi` and `swagger-ui-express` were already in package.json.
  The test uses ajv 6, which is installed as a dependency of eslint, not declared by this package.

## Findings while documenting (not fixed: outside this task's files)

- A malformed `cursor` on `/analyses`, `/analyses/{id}/files` and `/analyses/{id}/edges` answers **500 INTERNAL**:
  the data layer throws `DbError('INVALID_CURSOR')` and `errorHandler` does not map `DbError`. Should be a 400.
  Stated in the document's description.
- The API router's own `GET /health` (`{ ok: true }`) is unreachable: the ops router mounted before it at `/api` and
  `/api/v1` answers first (`{ status, uptimeSec }`). The document describes what is served.
- `ListAnalysesQuery.repo` is accepted and ignored by the handler (documented as such).

## Tests

`tests/api/openapi.test.ts` (17 tests): OAS 3.1 structure (no OAS validator is installed, so: required fields, unique
operation ids, path parameters declared and required, status keys, known security schemes, every `$ref` resolves,
every schema compiles with ajv); route parity both ways by walking the real Express router stack (router@2 `rawPath`
/ `slash`); every documented operation reachable over HTTP and its auth requirement holds (signed in and anonymous);
live responses validate against the documented schemas; docs page and assets; no secrets or local paths in the JSON.

## Not verified

- Swagger UI rendering in a real browser (only the HTML, init script and assets were fetched over HTTP).
- The document against an external OpenAPI validator (none installed; no network installs).
- 502/422 from `/branches` and `/repos` (they need network); documented from the code.
