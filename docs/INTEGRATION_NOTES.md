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
