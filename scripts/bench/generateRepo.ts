// Synthetic but realistic repository generator for benchmarks and large-graph tests.
// Layered TypeScript (ui -> api -> services -> domain -> infra -> shared) with barrels, `@/` aliases, type-only imports and a few
// deliberate cycles, plus a Python service package with relative and absolute imports. Deterministic for a given seed.
//
// Run as a benchmark:  npx tsx scripts/bench/generateRepo.ts 1000
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeFile, initCodeAnalysis } from '../../server/engine/analysis/analyze';
import { buildEdges, computeMetrics, externalUsage, findCycles } from '../../server/engine/analysis/graph';
import { buildGraphView } from '../../server/engine/analysis/graphView';
import { createResolver } from '../../server/engine/analysis/resolve';
import { isConfigFile } from '../../server/engine/analysis/languages';
import type { FileFacts } from '../../server/contracts/analysis';

export interface GenerateOptions {
  /** Approximate number of source files (barrels included). Config files are extra. */
  files: number;
  seed: number;
  /** When given, the repository is also written to this directory. */
  dir?: string;
}

export interface GeneratedRepo {
  files: { path: string; text: string }[];
  /** Number of deliberate import cycles planted (each is a 2-file loop). */
  plantedCycles: number;
  /** The file pairs forming those loops (pairs may merge into one larger SCC when they share a file). */
  plantedPairs: [string, string][];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LAYERS = ['ui', 'api', 'services', 'domain', 'infra', 'shared'] as const;
const EXTERNALS = ['react', 'zod', 'express', 'lodash', 'axios', 'date-fns', '@anthropic-ai/sdk', 'pg'];
const PY_EXTERNALS = ['requests', 'fastapi', 'pydantic', 'sqlalchemy', 'httpx'];
const PY_STDLIB = ['os', 'json', 'typing', 'pathlib', 'logging', 'asyncio'];

interface TsFile {
  path: string;
  layer: number;
  module: string;
  name: string;
}

export function generateRepo(options: GenerateOptions): GeneratedRepo {
  const rand = mulberry32(options.seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const out: { path: string; text: string }[] = [];
  const total = Math.max(6, Math.floor(options.files));
  const pyTotal = Math.floor(total * 0.2);
  const tsTotal = total - pyTotal;

  // ---- TypeScript: modules of about 10 files spread over the layers
  const ts: TsFile[] = [];
  const barrels = new Map<string, string[]>();
  let remaining = tsTotal;
  outer: for (let m = 0; ; m++) {
    for (let l = 0; l < LAYERS.length; l++) {
      if (remaining <= 0) break outer;
      const module = `${LAYERS[l]}/m${m}`;
      const size = Math.min(remaining - 1, 8 + Math.floor(rand() * 5));
      if (size <= 0) break outer;
      const names: string[] = [];
      for (let i = 0; i < size; i++) {
        const name = `f${m}_${l}_${i}`;
        ts.push({ path: `src/${module}/${name}.ts`, layer: l, module, name });
        names.push(name);
      }
      barrels.set(module, names);
      remaining -= size + 1;
    }
  }
  const byLayer: TsFile[][] = LAYERS.map((_, l) => ts.filter(f => f.layer === l));
  const planted: [TsFile, TsFile][] = [];
  const cycleCount = Math.max(1, Math.floor(ts.length / 400));

  for (const f of ts) {
    const lines: string[] = [];
    const lower = byLayer.slice(f.layer + 1).flat();
    const deps = new Set<TsFile>();
    const nDeps = lower.length ? 1 + Math.floor(rand() * 4) : 0;
    for (let i = 0; i < nDeps; i++) deps.add(pick(lower));
    for (const d of deps) {
      const style = rand();
      if (style < 0.4) lines.push(`import { ${d.name} } from '@/${d.path.slice(4, -3)}';`);
      else if (style < 0.6) lines.push(`import type { ${d.name}Type } from '@/${d.path.slice(4, -3)}';`);
      else if (style < 0.8)
        lines.push(`import { ${d.name} } from '@/${d.module}';`); // via the barrel
      else lines.push(`import { ${d.name} } from '${relative(f.path, d.path)}';`);
    }
    for (let i = 0; i < Math.floor(rand() * 3); i++) lines.push(`import ${i === 0 ? 'x0' : `x${i}`} from '${pick(EXTERNALS)}';`);
    lines.push(`import { readFileSync } from 'node:fs';`);
    lines.push('');
    lines.push(`export type ${f.name}Type = { id: string; n: number };`);
    lines.push(`export function ${f.name}(input: string): string {`);
    lines.push(`  const data = readFileSync(input, 'utf8');`);
    for (const d of deps) lines.push(`  void ${d.name}(data);`);
    lines.push(`  return data.trim();`);
    lines.push(`}`);
    for (let k = 0; k < 2 + Math.floor(rand() * 3); k++) {
      lines.push(`export const helper${k} = async (n: number) => {`);
      lines.push(`  if (n > ${k}) { return n * ${k + 2}; }`);
      lines.push(`  return ${f.name}(String(n));`);
      lines.push(`};`);
    }
    if (rand() < 0.3) {
      lines.push(`export class Service${f.name} {`);
      lines.push(`  run(n: number): number { return n + 1; }`);
      lines.push(`  async load(): Promise<void> { await helper0(1); }`);
      lines.push(`}`);
    }
    out.push({ path: f.path, text: lines.join('\n') + '\n' });
  }
  // Deliberate runtime cycles between two files of the same layer.
  for (let c = 0; c < cycleCount; c++) {
    const layerFiles = byLayer[Math.floor(rand() * LAYERS.length)];
    if (layerFiles.length < 2) continue;
    const a = layerFiles[Math.floor(rand() * layerFiles.length)];
    const b = layerFiles[Math.floor(rand() * layerFiles.length)];
    if (a === b) continue;
    planted.push([a, b]);
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const file = out.find(o => o.path === x.path);
      if (file) file.text = `import { ${y.name} as cyc_${y.name} } from '${relative(x.path, y.path)}';\nvoid cyc_${y.name};\n${file.text}`;
    }
  }
  for (const [module, names] of barrels)
    out.push({ path: `src/${module}/index.ts`, text: names.map(n => `export * from './${n}';`).join('\n') + '\n' });
  out.push({
    path: 'tsconfig.json',
    text: JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }, null, 2) + '\n',
  });
  out.push({ path: 'package.json', text: JSON.stringify({ name: 'synthetic-app', private: true }, null, 2) + '\n' });

  // ---- Python: service packages
  const pkgCount = Math.max(1, Math.ceil(pyTotal / 12));
  let pyLeft = pyTotal;
  for (let p = 0; p < pkgCount && pyLeft > 0; p++) {
    const pkg = `py/svc${p}`;
    out.push({ path: `${pkg}/__init__.py`, text: '' });
    const size = Math.min(pyLeft, Math.ceil(pyTotal / pkgCount));
    const mods: string[] = [];
    for (let i = 0; i < size; i++) {
      const name = `mod${i}`;
      mods.push(name);
      const lines: string[] = [];
      lines.push(`import ${pick(PY_STDLIB)}`);
      lines.push(`import ${pick(PY_EXTERNALS)}`);
      if (i > 0) lines.push(`from .${mods[Math.floor(rand() * i)]} import handle`);
      if (p > 0 && rand() < 0.3) lines.push(`from py.svc${Math.floor(rand() * p)} import mod0`);
      lines.push('');
      lines.push(`def handle(x):`);
      lines.push(`    return x`);
      lines.push('');
      lines.push(`class Worker${i}:`);
      lines.push(`    async def run(self, n):`);
      lines.push(`        return handle(n)`);
      out.push({ path: `${pkg}/${name}.py`, text: lines.join('\n') + '\n' });
    }
    pyLeft -= size;
  }

  if (options.dir) {
    for (const f of out) {
      const full = join(options.dir, f.path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, f.text);
    }
  }
  return { files: out, plantedCycles: planted.length, plantedPairs: planted.map(([a, b]) => [a.path, b.path]) };
}

function relative(from: string, to: string): string {
  const a = dirname(from).split('/');
  const b = to.slice(0, -3).split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  const up = a.length - i;
  const rel = [...Array<string>(up).fill('..'), ...b.slice(i)].join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

// ---------------------------------------------------------------- benchmark runner

async function bench(size: number): Promise<void> {
  const t0 = performance.now();
  const repo = generateRepo({ files: size, seed: 42 });
  const tGen = performance.now() - t0;
  const treeSitter = await initCodeAnalysis();

  const configs = new Map<string, string>();
  const code = repo.files.filter(f => {
    if (isConfigFile(f.path)) {
      configs.set(f.path, f.text);
      return false;
    }
    return true;
  });
  const t1 = performance.now();
  const facts: FileFacts[] = code.map(f => analyzeFile(f).facts);
  const tParse = performance.now() - t1;
  const rssAfterParse = process.memoryUsage().rss;

  const t2 = performance.now();
  const resolver = createResolver({ files: facts.map(f => f.path), configs });
  const edges = buildEdges(facts, resolver);
  const tResolve = performance.now() - t2;

  const t3 = performance.now();
  const cycles = findCycles(facts, edges);
  const metrics = computeMetrics(facts, edges, cycles);
  const ext = externalUsage(edges);
  const tGraph = performance.now() - t3;
  const t4 = performance.now();
  const view = buildGraphView({ files: facts, edges, externalPackages: ext, workspaces: resolver.workspaces, metrics });
  const tView = performance.now() - t4;

  const usage = process.resourceUsage();
  console.log(
    JSON.stringify({
      files: code.length,
      treeSitter,
      generateMs: Math.round(tGen),
      parseMs: Math.round(tParse),
      resolveMs: Math.round(tResolve),
      graphMs: Math.round(tGraph),
      viewMs: Math.round(tView),
      viewNodes: view.nodes.length,
      totalAnalysisMs: Math.round(tParse + tResolve + tGraph),
      edges: edges.length,
      internalEdges: metrics.internalEdgeCount,
      externalPackages: ext.length,
      cycles: cycles.length,
      plantedCycles: repo.plantedCycles,
      unresolved: metrics.unresolvedImportCount,
      heuristic: metrics.heuristicEdgeCount,
      rssAfterParseMB: Math.round(rssAfterParse / 1048576),
      peakRssMB: Math.round(usage.maxRSS / 1024),
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const size = Number(process.argv[2] ?? 1000);
  bench(size).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
