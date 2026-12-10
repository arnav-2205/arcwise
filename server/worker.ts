// Arcwise worker process (production-shaped mode): claims analysis jobs from BullMQ, runs them, writes results and
// job state to Postgres, publishes progress over Redis, and runs the stale-job recovery loop. Serves no HTTP.
// Requires DATABASE_URL and REDIS_URL; without them, run the web process alone (embedded mode).
import { ConfigError } from './config/env';
import { createRuntime, onShutdownSignals } from './runtime';

try {
  process.loadEnvFile('.env');
} catch {
  /* .env is optional */
}

try {
  const rt = await createRuntime({ role: 'worker' });
  await rt.startWorker();
  onShutdownSignals(() => rt.shutdown(), rt.log, rt.env.JOB_TIMEOUT_MIN * 60_000 + 30_000);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`Configuration error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
