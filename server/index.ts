// Arcwise web process: Express serves /api, /auth and the ops endpoints, and hands every other request to Next.js.
// With no DATABASE_URL/REDIS_URL it also runs analysis jobs in-process (embedded mode); see server/runtime.ts.
import path from 'node:path';
import next from 'next';
import { ConfigError } from './config/env';
import { buildApp } from './routes';
import { createRuntime, onShutdownSignals } from './runtime';

try {
  process.loadEnvFile('.env');
} catch {
  /* .env is optional */
}

let rt;
try {
  rt = await createRuntime({ role: 'web' });
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`Configuration error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
const runtime = rt;
if (runtime.inProcessWorker) await runtime.startWorker();

const dev = !runtime.env.isProd;
const nextApp = next({ dev, dir: process.cwd() });
const handle = nextApp.getRequestHandler();
await nextApp.prepare();

const app = buildApp(runtime, {
  fallthrough: a => {
    // The homepage is the authored Sylva world carrying Arcwise content, served as-is.
    a.get('/', (_req, res) => {
      // dotfiles: 'allow' only so a checkout under a dot-directory (e.g. .claude/worktrees) can serve it; the path is fixed.
      res.sendFile(path.resolve('public/landing-pages/arcwise-home.html'), { dotfiles: 'allow' });
    });
    a.use((req, res) => handle(req, res));
  },
});

const server = app.listen(runtime.env.PORT, () => {
  runtime.log.info(
    { port: runtime.env.PORT, mode: dev ? 'development' : 'production', queueMode: runtime.env.queueMode, dbMode: runtime.env.dbMode },
    `Arcwise ready on http://localhost:${runtime.env.PORT}`,
  );
});
server.keepAliveTimeout = 65_000;

onShutdownSignals(async () => {
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    // SSE streams hold connections open: end idle ones and give the rest a moment.
    server.closeIdleConnections();
    setTimeout(() => {
      server.closeAllConnections();
      resolve();
    }, 5_000).unref();
  });
  await runtime.shutdown();
}, runtime.log);
