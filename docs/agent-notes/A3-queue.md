# A3-queue: background processing and live progress

Scope: `server/queue/**`, `tests/queue/**`, `tests/support/fakeJobStore.ts`. Audit findings R-1 (in-memory queue) and R-2 (in-process progress events).

## Design decisions

- **The database is the source of truth.** All state transitions go through `JobStateStore` (contract in `server/contracts/jobs.ts`). Redis/BullMQ only carries "please run job X" messages. If Redis is flushed, no result or state is lost; `recoverStaleJobs` plus a startup re-enqueue of `queued` jobs rebuild the transport.
- **One lifecycle, many transports.** `runJob` implements the whole lifecycle; `InMemoryQueue` and `BullMqQueue` only schedule, retry and deliver. Retry policy (`willRetry`) is decided in `runJob` and written to the store; the backends just obey the outcome.
- **Priority:** lower number runs first (BullMQ convention), default `10`.
- **Attempts** are counted by the store (`claim` increments). `attempt` in `JobContext` is the store value. A crash consumes an attempt.
- **Error classification** (`errors.ts`, `classifyError`):
  - not retryable: `retryable: false`, names `ValidationError|ZodError|LimitError|...`, codes `VALIDATION|LIMIT_EXCEEDED|BAD_REQUEST|FORBIDDEN|NOT_FOUND`, HTTP 4xx except 408/425/429, cancellation.
  - retryable: `retryable: true`, network codes (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, ...), HTTP 408/425/429/5xx, timeouts.
  - unknown errors are treated as retryable (bounded by `JOB_MAX_ATTEMPTS`). Processors should throw `JobError(message, code, retryable)` for anything they know is final (e.g. repo too large). The pipeline currently throws plain `Error`s for limit violations, so the lead must convert those to `JobError(..., false)` or they will be retried.
- **Abort reasons.** `AbortController.abort(new JobAbortReason('cancel'|'timeout'|'shutdown'))`. cancel -> `markCancelled`; timeout -> `fail('TIMEOUT', willRetry by policy)`; shutdown -> `fail('SHUTDOWN', willRetry=true)` regardless of attempts (the job is released, not blamed).
- **No double execution.** `claim` is atomic in the store. If a processor ignores its abort signal, `runJob` stops waiting after `abortGraceMs` (default 10 s) and abandons it; the zombie could then overlap with a retry. Processors must honour `ctx.signal`.
- **Cancel semantics.** `queue.cancel(id)` = `store.requestCancel` (using the record's own userId; the route must have authorised the caller already) + remove from queue if queued + abort if running (in-process controller, plus `arcwise:cancel` pub/sub for BullMQ). Running jobs also poll `isCancelRequested` on every heartbeat tick, so a lost pub/sub message delays cancel by at most `JOB_HEARTBEAT_MS`.
- **SSE** subscribes to the bus BEFORE reading the DB snapshot, always sends the snapshot first (even with `Last-Event-ID`, so a reconnect to a finished job learns it finished), then streams events whose `seq` is greater than everything already delivered. The 15 s tick also re-reads the job: this repairs lost pub/sub messages and drives stale detection. If the bus subscription fails the stream polls every 2 s.

## Files

| File | Responsibility |
| --- | --- |
| `types.ts` | `JobQueue`, `JobProcessor`, `JobContext`, `DeadLetterRecord`, `QueueConfig` + `queueConfigFromEnv(env)`, `QueueLogger` (pino-compatible), `DEFAULT_PRIORITY` |
| `errors.ts` | `classifyError`, `JobError`, `JobAbortReason` |
| `backoff.ts` | `backoffDelayMs(attempt, base, jitter, random)` = `base * 2^(attempt-1)`, jitter only shortens |
| `runJob.ts` | the lifecycle (claim, heartbeat/cancel poll, timeout, classify, terminal transition, publish) |
| `cancel.ts` | `recordCancel`: DB cancel request + publish |
| `inMemoryQueue.ts` | reference implementation: concurrency, priority, dedupe, retries, dead-letter list, graceful close |
| `bullmqQueue.ts` | BullMQ adapter |
| `redis.ts` | ioredis construction per role, `checkRedis` |
| `progressBus.ts` | `LocalProgressBus`, `RedisProgressBus`, `toProgressEvent`, zod `progressEventSchema` |
| `recovery.ts` | `recoverStaleJobs`, `startRecoveryLoop` |
| `sse.ts` | `streamProgress` |
| `tests/support/fakeJobStore.ts` | in-memory `JobStateStore` with the atomic semantics the DB must have |

## Public API (examples)

```ts
import { loadEnv } from '../config/env';
import { queueConfigFromEnv, InMemoryQueue, BullMqQueue, LocalProgressBus, RedisProgressBus,
         createRedisConnection, checkRedis, recoverStaleJobs, startRecoveryLoop, streamProgress } from '...';

const env = loadEnv();
const config = queueConfigFromEnv(env);

// Embedded mode
const bus = new LocalProgressBus(log);
const queue = new InMemoryQueue({ store, bus, config, log });

// Redis mode (queueMode === 'redis'); BullMqQueue owns and quits the connections it creates
const url = env.REDIS_URL!;
const bus = new RedisProgressBus({
  publisher: createRedisConnection(url, 'publisher', log),
  createSubscriber: () => createRedisConnection(url, 'subscriber', log),
  log,
});
const queue = new BullMqQueue({ store, bus, config, log, createConnection: role => createRedisConnection(url, role, log) });
console.warn((await checkRedis(createRedisConnection(url, 'producer'))).warning);

// Web process: enqueue + cancel only. Worker process: also start().
await queue.enqueue({ analysisId, userId, priority: 5 }, { idempotencyKey: reqId }); // -> { deduped }
await queue.start(async ctx => {
  await ctx.report(stages);                 // persists via store (seq bump) AND publishes
  if (ctx.signal.aborted) return;           // honour cancel/timeout/shutdown
});
const loop = startRecoveryLoop({ store, queue, bus, staleAfterMs: env.JOB_STALE_AFTER_MS, intervalMs: 15_000 });

// Route: after authenticating and authorising
await streamProgress({ req, res, analysisId, getJob: () => store.get(analysisId), bus, staleAfterMs: env.JOB_STALE_AFTER_MS, log });

// Shutdown
await loop.stop(); await queue.close(); await bus.close();
```

Dead letters: `InMemoryQueue.deadLetters()`; in Redis, jobs in queue `arcwise-analysis-dead` with data `{analysisId, userId, lastError:{code,message}, attempts, failedAt}`. Failed BullMQ jobs are retained 7 days / 5000 for inspection; completed 1 h / 1000.

## BullMQ mapping

Queue `arcwise-analysis`; `jobId = analysisId`; `attempts = JOB_MAX_ATTEMPTS`; `backoff: {type:'custom'}` with Worker `settings.backoffStrategy` = same formula as in-memory; `priority`; `removeOnComplete {age:3600,count:1000}`; `removeOnFail {age:7d,count:5000}`; Worker `concurrency = WORKER_CONCURRENCY`, `lockDuration 60 s`, `stalledInterval 30 s`, `maxStalledCount 2` (all overridable through options).
`runJob` outcome `failed + willRetry` makes the BullMQ handler throw (BullMQ retries with the backoff); final failure throws `UnrecoverableError` and a dead-letter record is written. A retained finished job with the same id is removed before re-adding (otherwise BullMQ would ignore a recovery re-enqueue). A stalled re-delivery (`stalledCounter > 0`) whose DB row is still `running` is requeued in the DB only if the heartbeat is older than `JOB_STALE_AFTER_MS`; with a fresh heartbeat it throws (retry later) to avoid running two processors.
Shutdown: `worker.close()` (stops fetching, waits), after `closeDeadlineMs` in-flight jobs are aborted with `shutdown` (DB row goes back to `queued`, BullMQ retries it), then a forced close.

## Redis compatibility

BullMQ needs Lua scripting (`EVAL`), blocking commands (`BRPOPLPUSH`/`BZPOPMIN`), `maxmemory-policy noeviction`, and a persistent TCP connection.
Stated from BullMQ/vendor documentation; NOT verified here (no Redis available):
- Local Redis, Docker Redis, Redis Cloud, Memurai on Windows: compatible.
- Upstash over TCP (`rediss://`): works, but BullMQ polls constantly and every command counts against the quota/plan; use a fixed-price plan.
- HTTP/REST-only serverless Redis (e.g. Upstash REST API, Vercel KV REST): NOT compatible.
- Managed Redis often forbids `CONFIG`; `checkRedis` then returns a `POLICY_UNKNOWN` warning, so confirm `noeviction` in the provider console.
- TLS: use `rediss://`; ioredis enables TLS from the scheme.

## Tests and results

```
npx vitest run tests/queue     # 7 files: 99 passed, 7 skipped (live BullMQ contract)
npx vitest run                 # whole suite: 11 files, 164 passed, 7 skipped, 0 failed
npx tsc --noEmit               # clean
npx eslint server/queue tests/queue tests/support    # clean
npx prettier --check server/queue tests/queue tests/support   # clean
```
(Numbers from the last run in this worktree, after merging `upgrade/engineering-v2`.) Mutation spot checks: changing the backoff exponent fails 6 tests; removing the SSE seq dedupe fails 2.

Live BullMQ contract (`TEST_REDIS_URL=redis://localhost:6379 npx vitest run tests/queue/contract.test.ts`, FLUSHES that database) is **PENDING**: never executed, because no Redis was available. The BullMQ adapter is verified only through mocked-`bullmq` option tests (`tests/queue/bullmqQueue.test.ts`) which prove what is passed to BullMQ, not how BullMQ behaves. In particular untested live: stalled-job redelivery, `removeOnComplete` interplay with re-enqueue, graceful close with active jobs, ioredis v6 + BullMQ 6.7 `connection` reuse.

## Limitations

- `InMemoryQueue` loses queued (not yet running) jobs on restart; the lead should re-enqueue `queued` jobs from the store at startup (no store method lists queued jobs; a `findQueued()` on `JobStateStore` would help).
- A BullMQ job whose attempts are exhausted by stall redeliveries while the DB row is `queued` is left for manual attention (logged).
- Unknown error types are retried up to `JOB_MAX_ATTEMPTS`, which can re-spend LLM budget for a deterministic bug.
- Dead-letter list in memory is capped at 1000 and is lost on restart.
- Idempotency keys in Redis expire after 24 h; in memory they live while the job is tracked.
- Heartbeat granularity: a job hung inside synchronous CPU work longer than `lockDuration` will be reported stalled by BullMQ.

## Blockers / needed from the lead

- The foundation files were missing from the worktree initially; merged `upgrade/engineering-v2` as instructed. No contract changes were required.
- Suggested: `JobStateStore.findQueued(limit)` for startup re-enqueue; `lib/types` unchanged.
