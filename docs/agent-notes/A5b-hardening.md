# A5b-hardening: protecting Arcwise itself

Scope: untrusted repositories, authentication, HTTP hardening. Audit findings addressed: S-1, S-2, S-3 (config side), S-4, S-5 (middleware side), S-7, S-10, S-11, S-12.
Nothing here is wired into `routes.ts`/`index.ts`; the lead integrates (see "Integration checklist").

## Files

| File | Responsibility |
|---|---|
| `server/security/repoUrl.ts` | `parseRepoUrl`, `parseRefName`: whitelist parsing of repo URLs and git refs |
| `server/security/paths.ts` | `resolveInside(root, rel)`, `safeSegments`, `isInside`: symlink-refusing path containment |
| `server/security/gitFetch.ts` | minimal git environment, hardened `-c`/clone args, `runGit` (timeout + tree kill + live size polling), temp-dir registry, `measureDir` |
| `server/engine/source.ts` | `loadGithub`, `listBranches`, `loadFixture`, `parseGithubUrl`, new `walkRepo`; hardened in place, exports preserved |
| `server/authn/password.ts` | scrypt hashing, `needsRehash`, dummy verification, password policy |
| `server/authn/session.ts` | server-side sessions, cookie helpers, `resolveSession` |
| `server/authn/throttle.ts` | `AttemptLimiter` interface + bounded in-memory implementation |
| `server/authn/middleware.ts` | `authenticate()`, `requireUser()`, `req.user` typing |
| `server/authn/router.ts` | `createAuthRouter`: signup, login, logout, GitHub OAuth |
| `server/authn/index.ts` | barrel |
| `server/http/securityHeaders.ts` | `securityHeaders(env)` (helmet + Permissions-Policy), `noCors()` |
| `server/http/csrf.ts` | `requireSameOrigin()` |
| `server/http/rateLimit.ts` | `createRateLimiters()`, `sseConnectionCap()` |
| `tests/security/hardening/*.test.ts`, `tests/support/fakeAuthStore.ts` | tests |

## Repository hardening

### URL and ref validation
`parseRepoUrl(input)` returns `{ owner, repo, cloneUrl, canonical }` or throws `badRequest` (`AppError`, 400). One case-sensitive regex over the raw string, no trimming or normalisation, so nothing is "fixed up": `https://github.com/<owner>/<repo>[.git][/]`, owner 1..39 chars (alphanumeric/hyphen, no leading or trailing hyphen), repo 1..100 chars of `[A-Za-z0-9._-]`, never `.`, `..`, `.git` or a leading `-`. Total input at most 200 chars, no control characters or whitespace. 56 negative cases are table-tested (schemes, hosts, userinfo, ports, IP literals, trailing dot, uppercase, homoglyphs, punycode, percent-encoding, `..`, extra segments, query, fragment, NUL/newline, overlong, leading dash).

```ts
parseRepoUrl('https://github.com/octocat/hello-world.git');
// { owner: 'octocat', repo: 'hello-world', cloneUrl: 'https://github.com/octocat/hello-world.git', canonical: 'https://github.com/octocat/hello-world' }
parseRefName('feature/login'); // returns the name, or throws badRequest
```
`parseRefName` implements a conservative subset of `git check-ref-format`: charset `[A-Za-z0-9._/+-]` (so no space, `~^:?*[\`, `@{`, control characters or non-ASCII), no leading `-` or `/`, no trailing `/` or `.`, no `..`, `//`, `.lock` suffix on a component, leading `.` on a component, length at most 200. It rejects some names git permits (e.g. non-ASCII branch names): deliberate fail-closed choice.

`parseGithubUrl` (legacy, used by `routes.ts`) now delegates to `parseRepoUrl`, returns `null` instead of throwing, and forgives only surrounding spaces.

### Clone (`loadGithub`)
Order: validate URL, validate branch, create the temp container, build a minimal environment, run `git clone` under supervision, `rev-parse`, walk, return a `RepoSource` whose `cleanup()` removes the container. Any failure removes the container before the error propagates.

- Environment (`buildGitEnv`): only `PATH, SYSTEMROOT, WINDIR, TEMP, TMP, COMSPEC, PATHEXT, TMPDIR, LANG, LC_ALL` are copied (case-insensitively, for Windows), plus `HOME/USERPROFILE/XDG_CONFIG_HOME` = a private empty directory, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL` = null device, `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=echo`, `GIT_ALLOW_PROTOCOL=https`. `DATABASE_URL`, `ANTHROPIC_API_KEY`, the session secret and everything else are dropped. Verified by a unit test on the builder and by a test that runs a fake git child and reads the environment it actually received.
- Null device: Git for Windows rejects the Win32 path `os.devNull` returns (`\\.\nul`, observed: `unable to access '\\.\nul': Invalid argument`), so `NULL_DEVICE` is `NUL` on Windows and `/dev/null` elsewhere.
- Arguments (`buildCloneArgs`): `-c core.hooksPath=<null> -c core.symlinks=false -c core.fsmonitor=false -c protocol.allow=never -c protocol.https.allow=always -c transfer.fsckObjects=true -c submodule.recurse=false clone --no-recurse-submodules --depth 1 --single-branch --no-tags --filter=blob:limit=<maxFileKb>k --template= [--branch <ref>] -- <url> <dir>`. `--template=` stops sample hooks being copied in. `core.symlinks=false` means a committed symlink is checked out as an inert text file containing the link target (tested end to end with a symlink committed through git plumbing, which works on Windows).
- Supervision (`runGit`): a timeout (`cloneTimeoutSec`, default 120) and a poller (default every 250 ms, `pollMs`) that measures the clone directory with `lstat` only (bytes including `.git`, and file count excluding `.git`). When `maxMb` or `maxFiles` is exceeded the process tree is killed (`taskkill /T /F` on Windows; process-group `SIGKILL` on POSIX, the child runs detached) and the clone fails with a 422 limit error. The walk enforces the same limits again afterwards.
- Temp directories: `createTempDir()` makes a random `mkdtemp` directory, `chmod 0700`, records it in a registry; removal happens in `finally`/`catch`, on `process.on('exit')`, and on SIGTERM/SIGINT (which only calls `process.exit` itself when it is the sole listener, so it never suppresses the application's own graceful shutdown).
- Errors are `AppError`: 400 invalid URL/branch, 422 not found / branch missing / size or file limit, 502 timeout or other clone failure.

### The walk (`walkRepo`) and `readText`
`lstat` only; symlinks and special files are skipped and counted in `skipped` (`'symlink'`, `'special file'`); every file's `realpath` must stay inside the root's `realpath` (catches junctions in parents); per-file cap (`maxFileKb`, default 1000), total file-count cap and total size cap throw 422; binary files (NUL byte) are skipped; unreadable files are skipped and counted. `readText` goes through `resolveInside`, which rejects (returns `null` to the caller) absolute paths, drive letters, any colon, backslashes, NUL/control characters, `..` (including `...` and `.. ` Windows aliases), refuses a symlink in ANY path component (`lstat` each), and re-checks `realpath` containment. Known residual: a TOCTOU window between the check and the read exists in principle; the clone directory is private (0700) and git has finished before any read, so nothing else writes there.

### Test-only transport
`loadGithub/listBranches(..., options.testHooks)` accepts `{ resolveUrl, gitCommand }`. `resolveUrl` rewrites the already validated clone URL (to a local bare repo) and switches the protocol allow-list to `file`; `gitCommand` substitutes the git executable (tests use `node -e` as a fake git to exercise the timeout and live size kill deterministically). It is a separate parameter that request data never reaches: URL and branch are validated first, so a `file://` URL fails with 400 even when the hook is installed (tested). The lead must never forward request-derived data into `testHooks`.

### Limits as parameters
`RepoLimits = { maxFiles, maxMb, maxFileKb?, cloneTimeoutSec? }`. Pass Env values: `ARCWISE_MAX_FILES`, `ARCWISE_MAX_REPO_MB`, `ARCWISE_MAX_FILE_KB`, `ARCWISE_CLONE_TIMEOUT_SEC`. These modules never read `process.env` (except the allow-listed OS variables copied into the git environment).

## Authentication (`server/authn`)

Passwords: `scrypt$N$r$p$salt$hash` (base64 salt/hash), target N=2^15 r=8 p=1, 16-byte salt, 64-byte key, `maxmem` computed from the parameters. Input is NFKC-normalised. `verifyPassword(pw, stored)` parses the stored parameters (rejecting absurd ones: N above 2^20, r above 32, p above 16, non power of two, short salt/hash) and compares with `timingSafeEqual`. For null/corrupt/unknown hashes it runs a full scrypt against a lazily built dummy hash. `needsRehash(stored)` is true when N, r, p or key length are below the target. Policy: 8..128 chars, a 60-entry embedded common-password list (case-insensitive), single repeated character rejected.

Sessions: 32 random bytes, base64url (43 chars, validated before any store lookup). Cookie `__Host-aw_session` (Secure, Path=/, no Domain) in production, `aw_session` in development; always HttpOnly, SameSite=Lax, Max-Age 30 days. Only `sha256(token)` hex is stored. Absolute lifetime 30 days (`expiresAt` set at creation), idle timeout 14 days measured from `lastSeenAt`, `touchSession` at most once a minute. Expired/idle sessions are deleted on use. `logout` deletes the row (so a replayed cookie fails: tested); `store.deleteAllSessions(userId)` revokes all of a user's sessions. A store failure while resolving a session becomes a 500 rather than a silent sign-out.

Middleware: `authenticate({ store, isProd, log })` sets `req.user` (a `UserRecord`) and `req.sessionTokenHash`; bad cookies never throw. `requireUser()` raises `unauthenticated()` (401).

Router: `createAuthRouter({ store, env, log, limiter, fetch?, now?, onGithubToken? })` mounts `POST /signup`, `POST /login`, `POST /logout`, `GET /github`, `GET /github/callback` (mount it at `/auth`). Wrong password, unknown user, GitHub-only account and malformed body all produce the same 401 `UNAUTHENTICATED` message, and all run a full scrypt. Signup returns 409 with the legacy message for an existing email (account existence is disclosed on signup, as before; login does not disclose it). Every outcome calls `store.recordAudit` (`auth.signup`, `auth.login`, `auth.login_failed`, `auth.logout`, with `metadata.outcome`) and logs a structured line; the IP is an HMAC-SHA256 truncated to 16 hex chars; an audit write failure is logged and does not fail the request. OAuth: signed single-use state cookie (HMAC, 10 minutes), `safeNext` redirect validation, in production the callback URL comes only from `ARCWISE_BASE_URL` (never the Host header). The GitHub token is NOT persisted: the `AuthStore` contract has no token field, so it is discarded unless the lead passes `onGithubToken` (which should seal it with `server/engine/gate/crypto` only when `ARCWISE_ENCRYPTION_KEY` exists).

Throttling: `AttemptLimiter { retryAfterSec(keys), recordFailure(keys), reset(keys) }`. `MemoryAttemptLimiter` keeps a sliding window of failure timestamps per key. Defaults: `login:ip` 20 failures per 15 min, `login:acct` (key is sha256 of the lowercased email, so unknown emails are tracked identically) 5 per 15 min, `signup:ip` 10 attempts per hour; on breach a lockout of 60 s doubling per further breach up to 15 min (signup: 5 min up to 60 min); strikes are remembered one window after a lockout ends. Memory is bounded: `maxKeys` (default 10,000) with least-recently-used eviction plus expiry of idle entries. A Redis implementation can be injected as `limiter`. Trade-off: a per-account lockout allows someone to lock a known email out for a few minutes; the lockout is short and capped, and the per-IP limit is the main defence against spraying. An attacker flooding keys can evict legitimate lockouts from the LRU: acceptable for the in-memory implementation, which is not shared across processes either; use a Redis limiter in multi-process deployments.

## HTTP hardening

- `securityHeaders({ isProd })`: CSP exactly as specified (no `upgrade-insecure-requests`, which would break plain-http development), HSTS only in production (180 days, includeSubDomains), `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, COOP and CORP `same-origin`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, no `X-Powered-By`. **Why `script-src 'unsafe-inline'`**: Next.js injects inline bootstrap/hydration scripts and the static landing pages under `public/` ship inline scripts; without it the site would not render. This reduces CSP's protection against injected script. Follow-up: nonces via Next middleware and moving the landing pages' inline scripts into files, then remove `'unsafe-inline'`. `style-src 'unsafe-inline'` is for React/Next style attributes.
- `noCors()`: refuses OPTIONS preflights (`Access-Control-Request-Method` present) with 403 and makes `Access-Control-*` headers impossible to emit downstream. Not a replacement for `requireSameOrigin`.
- `requireSameOrigin({ allowedHosts?, sessionCookieNames? })`: for POST/PUT/PATCH/DELETE: `Sec-Fetch-Site` `cross-site`/`same-site` is refused (browser-set, unforgeable by page script); else `Origin` host must equal `Host` (or an allowed host; `Origin: null`, garbage and non-http schemes refused); else `Referer` host likewise; else `Sec-Fetch-Site: same-origin|none` passes; else a request with neither header passes ONLY if it carries no session cookie (browsers always send Origin on cross-origin writes, so header-less means a non-browser client with no ambient credentials). Host is compared as sent (host:port); behind a Host-rewriting proxy pass the public host in `allowedHosts`. Apply to ALL routes including `/auth` (S-5). 27-case matrix tested.
- `createRateLimiters({ redis?, general?, auth?, analysisCreate? })`: express-rate-limit v8, draft-8 headers, keyed by `ipKeyGenerator(req.ip)` (analysis-create by user id when signed in), 429 through `AppError('RATE_LIMITED')` with `Retry-After`. Defaults: general 300/min, auth 20/15 min, analysis creation 10/hour. With `redis: { sendCommand }` it uses `rate-limit-redis` (namespaced `arcwise:rl:<name>:`). `sseConnectionCap(max = 5)`: concurrent SSE connections per user (IP when anonymous), released on `close`/`finish`; per-process counts.

## Integration checklist (lead)

1. `server.set('trust proxy', env.TRUST_PROXY)` (default 0); mount order: `requestId`, `securityHeaders(env)`, `noCors()`, `requireSameOrigin({ allowedHosts: [host of ARCWISE_BASE_URL] })` on EVERYTHING including `/auth`, `authenticate({ store, isProd: env.isProd, log })`, `/auth` with `limiters.auth` then `createAuthRouter`, `/api` with `limiters.general`, `limiters.analysisCreate` on analysis creation, `sseConnectionCap()` on the SSE route, `errorHandler` last.
2. Delete/replace `server/auth.ts`: its `Request.user?: User` declaration conflicts with this module's `user?: UserRecord` (TS2717). See "Type conflict".
3. Pass Env limits into `loadGithub(url, branch, { maxFiles, maxMb, maxFileKb, cloneTimeoutSec }, { log })`. Catch nothing special: failures are `AppError`s.
4. Call `cleanup()` on every `RepoSource` (and keep the existing job-level `finally`); abandoned directories are still removed at process exit.
5. Optionally call `needsRehash`: the `AuthStore` contract has no method to update a password hash, so rehash-on-login is NOT implemented (see contract requests).

## Tests and results (real, this machine: Windows 11, Node 22, git 2.51.0.windows.1)

```
npx vitest run tests/security/hardening
  Test Files  8 passed (8)
  Tests       302 passed | 2 skipped (304)
npx vitest run          (whole suite, 12 files)
  Tests       367 passed | 2 skipped (369), 0 failures
npx prettier --check <my paths>   -> all files formatted
npx eslint <my paths>             -> clean
npx tsc --noEmit                  -> 2 errors, both the req.user conflict with legacy server/auth.ts (below); nothing else
```
The 2 skipped tests are the symlink tests (`paths.test.ts` and `source.test.ts`): this Windows machine returns `EPERM` from `fs.symlink`, so they call `ctx.skip` with that reason and will run on Linux CI. The symlink case is nonetheless covered here end to end through a symlink committed with git plumbing (`core.symlinks=false` checks it out as inert text). Timeout, size-kill and file-kill tests run a fake git (`node -e`) rather than a hanging real clone; they take 0.2 to 0.5 s each. The timeout test uses a 0.4 s real timeout (no way to test a process kill without a real child); no other test sleeps. Redis rate limiting is tested only against a fake `sendCommand`, NOT a live Redis.

## Limitations and unverified items

- Never run against github.com (no network in tests): the real `https` path and GitHub-specific error text (`classify()`) are unexercised; clone tests use local `file://` repositories with the test transport.
- `--filter=blob:limit` is advisory (blobs needed for checkout are fetched anyway) and local-file servers ignore it with a warning; the live size poll is the real control. Polling has latency up to `pollMs` plus the time to measure, so a fast network can overshoot the limit by that much before the kill.
- A repository can still be large in a single pack download before files appear in the work tree: bytes include `.git` so the pack counts, but a single huge pack is measured only as it grows.
- Interactive/OAuth flows were tested with a fake `fetch`; real GitHub OAuth remains unverified (no OAuth app).
- The in-memory `AttemptLimiter` and `sseConnectionCap` are per process.
- GitHub-only users are not given a password path; account linking is out of scope.
- SIGTERM/SIGINT handling is installed lazily on first temp dir creation and not unit-tested (would require killing the test process).

## Contract and type changes requested from the lead

1. `AuthStore.updatePasswordHash(userId, hash)`: required to implement rehash-on-login (`needsRehash`). Without it, upgraded cost applies to new accounts only.
2. Optional `AuthStore` token storage (`saveGithubToken`/`getGithubToken`, sealed) if the lead wants OAuth tokens persisted.
3. **Type conflict**: `server/authn/middleware.ts` augments `Request.user` as `UserRecord`; the legacy `server/auth.ts` augments it as `User`, so `tsc` reports TS2717 until `server/auth.ts` is removed or its augmentation dropped (and any code reading `req.user.login`/`.token` migrated; `UserRecord` has no `login`).
4. `lib/types.ts`: none needed.

## Blockers
None. No packages were missing (`helmet`, `express-rate-limit`, `rate-limit-redis`, `supertest`, `pino` all present).
