# Lead integration notes (working file)

Items surfaced by wave-1 agent reports that the lead must act on during integration. Folded into the final docs, then removed.

## From A3-queue (merged, verified: 171 passed / 7 skipped)
1. Pipeline limit errors (repo size, file count) are plain `Error`s today; convert them to `new JobError(msg, 'LIMIT_EXCEEDED', false)` or they are classified unknown and retried.
2. `JobStateStore` has no way to list queued jobs, so `InMemoryQueue` loses them on restart. Add `findQueued(limit)` to the contract and to A2's DB implementation; re-enqueue at startup.
3. `queue.cancel(id)` trusts the stored userId. The cancel ROUTE must authorise the caller first.
4. Web process (redis mode): `RedisProgressBus` + `BullMqQueue` for enqueue/cancel only. Worker process also calls `start(processor)`.
5. Unknown errors are retried up to JOB_MAX_ATTEMPTS: a deterministic bug can re-spend LLM budget. Classify known deterministic pipeline failures as non-retryable.
6. Live BullMQ run PENDING (no Redis). Contract suite runs with `TEST_REDIS_URL`; it FLUSHES the target Redis DB.

## From A6b-evaluation (merged, verified: 250 passed / 7 skipped overall)
1. Correction of the lead's own error: minN for delta=2, alpha=0.025 is **183** (ln(0.025)/ln(0.98)=182.59), not 184. Contract comment fixed. The agent caught it; at n=182 the exact bound is 2.0065 points, at 183 it is 1.9956.
2. Routes must switch from the OLD `runReplay` (bootstrap gate, kept only for the current routes/tests) to `runEvaluation` + `toLegacyReport`. `decision === 'validated'` is the ONLY proven state. Old `runReplay` must be deleted once routes are migrated.
3. `EvaluationMethod` widened (bca, t, bounded-range-exact) and optional fields added (metricDescription, temperature, repeats, errorRate, warnings). DB columns: store the extras in `details` jsonb or add columns (A2 decision at merge).
4. Limitations reported by the agent: low power with few discordant pairs (identical candidate with ~4/400 discordant validates ~37% of the time, measured); Monte-Carlo coverage check is binary-only; no multiple-comparison correction across recommendations on the same inputs; a judge call failing twice counts as an error, not a tie.
5. NOT verified: no real provider or judge call; `httpCaller` exercised with a fake fetch only.

## From A5b-hardening (merged, verified: 552 passed / 9 skipped overall; hardening suite 302 passed / 2 skipped)
Known and expected: `tsc` shows exactly 2 errors (TS2717/TS2741, `req.user` is `User` in legacy `server/auth.ts` and `UserRecord` in `server/authn`). They disappear when `server/auth.ts` is deleted at integration. Code reading `req.user.login` must migrate (`UserRecord` has no `login`).
Integration checklist:
1. `app.set('trust proxy', env.TRUST_PROXY)` (default 0).
2. `securityHeaders(env)` + `noCors()` globally; `requireSameOrigin({allowedHosts})` on ALL routes including `/auth`.
3. `limiters.auth` before the auth router; `analysisCreate` on POST analyses; `sseConnectionCap` on the SSE route. Per-process only: inject a Redis store when REDIS_URL is set.
4. Pass Env limits into `loadGithub(url, branch, {maxFiles,maxMb,maxFileKb,cloneTimeoutSec}, {log})`; ALWAYS call `RepoSource.cleanup()`.
5. Source errors are now `AppError` (400 invalid, 422 limits/not found, 502 timeout/clone failure). The job layer must treat limit errors as NON-retryable (`JobError(..., false)`).
6. Add `AuthStore.updatePasswordHash(userId, hash)` to the contract + A2 repo, so `needsRehash` can upgrade hashes on login (currently only new accounts get the stronger cost).
7. GitHub token persistence is not implemented (AuthStore has no token column): the token is discarded unless `onGithubToken` is passed. Acceptable for now (sign-in only).
Not verified: no clone from real github.com (tests use local bare repos); OAuth only against a fake fetch; SIGTERM/SIGINT cleanup handlers not unit-tested; throttle and SSE cap are per process; `--filter=blob:limit` is advisory (the live size poll is the real control and can overshoot by one poll interval).
