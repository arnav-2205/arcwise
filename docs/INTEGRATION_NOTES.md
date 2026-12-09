# Lead integration notes (working file)

Items surfaced by wave-1 agent reports that the lead must act on during integration. Folded into the final docs, then removed.

## From A3-queue (merged, verified: 171 passed / 7 skipped)
1. Pipeline limit errors (repo size, file count) are plain `Error`s today; convert them to `new JobError(msg, 'LIMIT_EXCEEDED', false)` or they are classified unknown and retried.
2. `JobStateStore` has no way to list queued jobs, so `InMemoryQueue` loses them on restart. Add `findQueued(limit)` to the contract and to A2's DB implementation; re-enqueue at startup.
3. `queue.cancel(id)` trusts the stored userId. The cancel ROUTE must authorise the caller first.
4. Web process (redis mode): `RedisProgressBus` + `BullMqQueue` for enqueue/cancel only. Worker process also calls `start(processor)`.
5. Unknown errors are retried up to JOB_MAX_ATTEMPTS: a deterministic bug can re-spend LLM budget. Classify known deterministic pipeline failures as non-retryable.
6. Live BullMQ run PENDING (no Redis). Contract suite runs with `TEST_REDIS_URL`; it FLUSHES the target Redis DB.
