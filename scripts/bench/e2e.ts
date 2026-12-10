/**
 * Real-repository end-to-end benchmark.
 *
 *   npx tsx scripts/bench/e2e.ts <checkout> [<checkout> ...] [--api 200] [--dump <dir>]
 *
 * Each <checkout> is a local git working tree you cloned beforehand (for example `git clone --depth 1 <url> <dir>`).
 * For every checkout the script spawns a FRESH child process (so peak RSS belongs to one repository) that:
 *   1. stages a copy of the working tree WITHOUT its .git directory in a private temp dir (not timed), and reads the
 *      commit sha from .git (no git process is run),
 *   2. starts the real runtime in embedded mode: in-memory PGlite, in-process queue, NullLlm (no model, no consent),
 *      and an offline fetch (OSV lookups fail closed with a warning; nothing leaves the machine),
 *   3. serves the real Express app on 127.0.0.1:<random port>, signs a user up over HTTP and POSTs
 *      /api/analyses { fixture: 'helpdesk' } with fixturesDir pointing at the staging dir, where the checkout is staged
 *      under that allowed sample name (the API only accepts the built-in sample names). This is the "sample" loader:
 *      loadFixture copies the staged tree into a temp dir and walks it, so the "clone" stage below is a LOCAL copy +
 *      walk, not a network clone. The GitHub loader is not used because it always clones from github.com.
 *   4. waits for the job, then reads per-stage wall time from the job's stage timestamps, counts from the API and DB,
 *      and peak RSS from process.resourceUsage(),
 *   5. optionally measures API latency: N sequential GET /api/analyses/:id and GET /api/analyses (p50/p95/max).
 *
 * Results are printed as one JSON line per repository (prefix RESULT) and a Markdown table at the end.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';

const SELF = fileURLToPath(import.meta.url);
/** One of the sample names the API accepts; the checkout is staged under it in a private fixtures dir. */
const SAMPLE_SLOT = 'helpdesk';

export interface E2eResult {
  repo: string;
  commit: string;
  ok: boolean;
  error?: string;
  /** Code files loaded by the analysis ("clone" stage count) and graph nodes (non-test code files). */
  codeFiles: number;
  graphNodes: number;
  graphEdges: number;
  dbFiles: number;
  dbEdges: number;
  findings: number;
  callSites: number;
  recommendations: number;
  /** ms per pipeline stage (from the stage timestamps the pipeline records). */
  stages: Record<string, number | null>;
  /** POST -> job completed, ms. */
  totalMs: number;
  /** Assemble end -> job finishedAt (writing every row in one transaction), ms. */
  persistMs: number | null;
  rssBeforeMb: number;
  peakRssMb: number;
  documentBytes: number;
  warnings: string[];
  api?: { n: number; detail: Latency; list: Latency };
}
interface Latency {
  p50: number;
  p95: number;
  max: number;
}

function readCommit(dir: string): string {
  try {
    const gitDir = path.join(dir, '.git');
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref: ')) return head;
    const ref = head.slice(5);
    const loose = path.join(gitDir, ...ref.split('/'));
    if (existsSync(loose)) return readFileSync(loose, 'utf8').trim();
    const packed = readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
    const line = packed.split('\n').find(l => l.endsWith(` ${ref}`));
    return line ? line.split(' ')[0] : 'unknown';
  } catch {
    return 'unknown';
  }
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const round = (x: number) => Math.round(x * 10) / 10;

async function child(checkout: string, apiN: number, dumpDir: string | null): Promise<E2eResult> {
  // Imported here so the parent process stays light.
  const { createRuntime } = await import('../../server/runtime');
  const { buildApp } = await import('../../server/routes');
  const { createLogger } = await import('../../server/http/logger');
  const { NullLlm } = await import('../../server/engine/llm');
  const { sourceFiles, dependencyEdges } = await import('../../server/db/schema');

  const name = path
    .basename(checkout)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const commit = readCommit(checkout);
  const staging = mkdtempSync(path.join(os.tmpdir(), 'arcwise-bench-'));
  cpSync(checkout, path.join(staging, SAMPLE_SLOT), { recursive: true, filter: src => path.basename(src) !== '.git' });

  const rt = await createRuntime({
    role: 'web',
    envSource: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ARCWISE_MAX_FILES: '200000',
      ARCWISE_MAX_REPO_MB: '5000',
    },
    dataDir: ':memory:',
    logger: createLogger('silent'),
    llm: new NullLlm(),
    fetchImpl: (async () => {
      throw new Error('offline benchmark');
    }) as typeof fetch,
    fixturesDir: staging,
    rateLimits: { general: { limit: 1_000_000 }, analysisCreate: { limit: 1000 }, auth: { limit: 1000 } },
    recoveryIntervalMs: 600_000,
  });
  await rt.startWorker();
  const app = buildApp(rt);
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const same = { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };

  const result: E2eResult = {
    repo: name,
    commit,
    ok: false,
    codeFiles: 0,
    graphNodes: 0,
    graphEdges: 0,
    dbFiles: 0,
    dbEdges: 0,
    findings: 0,
    callSites: 0,
    recommendations: 0,
    stages: {},
    totalMs: 0,
    persistMs: null,
    rssBeforeMb: 0,
    peakRssMb: 0,
    documentBytes: 0,
    warnings: [],
  };
  try {
    const signup = await fetch(`${base}/auth/signup`, {
      method: 'POST',
      headers: same,
      body: JSON.stringify({ email: 'bench@example.com', password: 'a-long-benchmark-passphrase-1', name: 'bench' }),
    });
    if (signup.status !== 200) throw new Error(`signup ${signup.status}`);
    const cookie = (signup.headers.get('set-cookie') ?? '').split(';')[0];
    const auth = { ...same, Cookie: cookie };

    global.gc?.();
    result.rssBeforeMb = Math.round(process.memoryUsage().rss / 1048576);
    const t0 = performance.now();
    const created = await fetch(`${base}/api/analyses`, { method: 'POST', headers: auth, body: JSON.stringify({ fixture: SAMPLE_SLOT }) });
    if (created.status !== 202) throw new Error(`create ${created.status} ${await created.text()}`);
    const id = ((await created.json()) as { id: string }).id;
    let job = await rt.data.jobs.get(id);
    while (!job || !['completed', 'failed', 'cancelled'].includes(job.status)) {
      await new Promise(r => setTimeout(r, 25));
      job = await rt.data.jobs.get(id);
    }
    result.totalMs = Math.round(performance.now() - t0);
    result.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
    for (const s of job.stages)
      result.stages[s.key] = s.startedAt != null && s.endedAt != null && s.status !== 'pending' ? s.endedAt - s.startedAt : null;
    const assemble = job.stages.find(s => s.key === 'assemble');
    if (assemble?.endedAt && job.finishedAt) result.persistMs = job.finishedAt.getTime() - assemble.endedAt;
    if (job.status !== 'completed') throw new Error(`job ${job.status}: ${job.errorCode} ${job.errorMessage}`);
    result.codeFiles = Number(/([\d,]+) code files/.exec(job.stages.find(s => s.key === 'clone')?.count ?? '')?.[1].replace(/,/g, '') ?? 0);

    const docRes = await fetch(`${base}/api/analyses/${id}`, { headers: auth });
    const docText = await docRes.text();
    result.documentBytes = Buffer.byteLength(docText);
    const doc = JSON.parse(docText) as import('../../lib/types').Analysis;
    result.graphNodes = doc.graph?.nodes.length ?? 0;
    result.graphEdges = doc.graph?.edges.length ?? 0;
    result.findings = doc.findings.length;
    result.callSites = doc.callSites.length;
    result.recommendations = doc.recommendations.length;
    result.warnings = doc.warnings;
    const db = rt.data.handle.db;
    result.dbFiles = (await db.select({ id: sourceFiles.id }).from(sourceFiles).where(eq(sourceFiles.analysisId, id))).length;
    result.dbEdges = (await db.select({ id: dependencyEdges.id }).from(dependencyEdges).where(eq(dependencyEdges.analysisId, id))).length;
    if (dumpDir) {
      mkdirSync(dumpDir, { recursive: true });
      writeFileSync(
        path.join(dumpDir, `${name}.json`),
        JSON.stringify(
          {
            commit,
            overview: doc.overview,
            findings: doc.findings,
            callSites: doc.callSites,
            recommendations: doc.recommendations,
            warnings: doc.warnings,
            pricingAsOf: doc.pricingAsOf,
          },
          null,
          1,
        ),
      );
    }

    if (apiN > 0) {
      const time = async (url: string) => {
        const xs: number[] = [];
        for (let i = 0; i < 5; i++) await (await fetch(url, { headers: auth })).arrayBuffer(); // warm-up, not counted
        for (let i = 0; i < apiN; i++) {
          const s = performance.now();
          const r = await fetch(url, { headers: auth });
          await r.arrayBuffer();
          if (r.status !== 200) throw new Error(`${url} -> ${r.status}`);
          xs.push(performance.now() - s);
        }
        return { p50: round(pct(xs, 50)), p95: round(pct(xs, 95)), max: round(Math.max(...xs)) };
      };
      result.api = { n: apiN, detail: await time(`${base}/api/analyses/${id}`), list: await time(`${base}/api/analyses`) };
    }
    result.ok = true;
  } catch (e) {
    result.error = (e as Error).message;
  } finally {
    result.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
    await new Promise(r => server.close(r));
    await rt.shutdown();
    rmSync(staging, { recursive: true, force: true });
  }
  return result;
}

function runChild(checkout: string, apiN: number, dump: string | null): Promise<E2eResult> {
  return new Promise((resolve, reject) => {
    const args = [...process.execArgv, '--expose-gc', SELF, '--child', checkout, '--api', String(apiN)];
    if (dump) args.push('--dump', dump);
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', d => (out += String(d)));
    p.on('error', reject);
    p.on('close', code => {
      const line = out.split('\n').find(l => l.startsWith('RESULT '));
      if (!line) return reject(new Error(`child for ${checkout} exited ${code} without a result:\n${out}`));
      resolve(JSON.parse(line.slice(7)) as E2eResult);
    });
  });
}

function table(rs: E2eResult[]): string {
  const ms = (x: number | null | undefined) => (x == null ? 'n/a' : `${x.toLocaleString('en-US')} ms`);
  const rows = [
    '| Repository @ commit | Code files | Graph nodes / edges | Findings | Call sites | Load (copy + walk) | Parse | Map | Risk | Cost | Assemble | Persist | Total | Peak RSS |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const r of rs)
    rows.push(
      r.ok
        ? `| ${r.repo} @ \`${r.commit.slice(0, 7)}\` | ${r.codeFiles.toLocaleString('en-US')} | ${r.graphNodes.toLocaleString('en-US')} / ${r.graphEdges.toLocaleString('en-US')} | ${r.findings} | ${r.callSites} | ${ms(r.stages.clone)} | ${ms(r.stages.parse)} | ${ms(r.stages.map)} | ${ms(r.stages.risk)} | ${ms(r.stages.cost)} | ${ms(r.stages.assemble)} | ${ms(r.persistMs)} | ${ms(r.totalMs)} | ${r.peakRssMb} MB |`
        : `| ${r.repo} | FAILED: ${r.error} |`,
    );
  return rows.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    if (i < 0) return null;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
  };
  const apiN = Number(opt('--api') ?? 0);
  const dump = opt('--dump');
  const childDir = opt('--child');
  if (childDir) {
    const r = await child(path.resolve(childDir), apiN, dump ? path.resolve(dump) : null);
    process.stdout.write(`RESULT ${JSON.stringify(r)}\n`);
    process.exit(0);
  }
  if (!argv.length) {
    console.error('usage: npx tsx scripts/bench/e2e.ts <checkout> [<checkout> ...] [--api N] [--dump <dir>]');
    process.exit(2);
  }
  const cpu = os.cpus();
  console.log(
    `machine: ${cpu[0]?.model.trim()} (${cpu.length} logical), ${round(os.totalmem() / 2 ** 30)} GB RAM, ${os.type()} ${os.release()}, node ${process.version}`,
  );
  const results: E2eResult[] = [];
  for (const dir of argv) {
    const r = await runChild(path.resolve(dir), apiN, dump ? path.resolve(dump) : null);
    console.log(`RESULT ${JSON.stringify(r)}`);
    results.push(r);
  }
  console.log('\n' + table(results));
  if (apiN > 0) {
    console.log(`\nAPI latency, ${apiN} sequential requests each after 5 warm-up requests (ms):`);
    console.log('| Repository | Document bytes | GET /api/analyses/:id p50 / p95 / max | GET /api/analyses p50 / p95 / max |');
    console.log('| --- | ---: | ---: | ---: |');
    for (const r of results)
      if (r.api)
        console.log(
          `| ${r.repo} | ${r.documentBytes.toLocaleString('en-US')} | ${r.api.detail.p50} / ${r.api.detail.p95} / ${r.api.detail.max} | ${r.api.list.p50} / ${r.api.list.p95} / ${r.api.list.max} |`,
        );
  }
}

void main();
