/**
 * Operational endpoints: liveness (/health), readiness (/ready: database, and Redis when configured) and a minimal
 * Prometheus text exposition (/metrics: job counts by status and process uptime; no user data, no secrets).
 * /metrics is open in development, requires `Authorization: Bearer $ARCWISE_METRICS_TOKEN` when that is set, and is
 * disabled (404) in production without a token.
 */
import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { checkRedis } from '../queue/redis';
import type { Runtime } from '../runtime';

export async function readiness(rt: Runtime): Promise<{ ok: boolean; checks: Record<string, string> }> {
  const checks: Record<string, string> = {};
  let ok = true;
  try {
    await rt.data.handle.db.execute(sql`select 1`);
    checks.database = 'ok';
  } catch (err) {
    ok = false;
    checks.database = `error: ${err instanceof Error ? err.message.slice(0, 120) : 'unreachable'}`;
  }
  if (rt.redis) {
    const r = await checkRedis(rt.redis);
    if (!r.reachable) ok = false;
    checks.redis = r.reachable ? (r.warning ? `ok (warning: ${r.warning.code})` : 'ok') : 'unreachable';
  } else checks.redis = 'not-configured';
  return { ok, checks };
}

const sameToken = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function opsRoutes(rt: Runtime): Router {
  const r = Router();
  r.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptimeSec: Math.round((Date.now() - rt.startedAt) / 1000) });
  });
  r.get('/ready', async (_req, res) => {
    const { ok, checks } = await readiness(rt);
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not-ready', checks });
  });
  r.get('/metrics', async (req, res) => {
    const token = rt.flags.metricsToken;
    if (token) {
      const got = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1] ?? '';
      if (!sameToken(got, token)) {
        res.status(401).type('text/plain').send('unauthorized\n');
        return;
      }
    } else if (rt.env.isProd) {
      res.status(404).type('text/plain').send('not found\n');
      return;
    }
    const counts = await rt.services.analyses.countsByStatus();
    const lines = ['# HELP arcwise_jobs Analyses by job status.', '# TYPE arcwise_jobs gauge'];
    for (const s of ['queued', 'running', 'completed', 'failed', 'cancelled']) lines.push(`arcwise_jobs{status="${s}"} ${counts[s] ?? 0}`);
    lines.push(
      '# HELP process_uptime_seconds Seconds since this process started.',
      '# TYPE process_uptime_seconds gauge',
      `process_uptime_seconds ${((Date.now() - rt.startedAt) / 1000).toFixed(1)}`,
      '# HELP arcwise_queue_mode Queue transport of this process (1 = active).',
      '# TYPE arcwise_queue_mode gauge',
      `arcwise_queue_mode{mode="${rt.env.queueMode}"} 1`,
    );
    res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
  });
  return r;
}
