/**
 * Performance regression guards. These are deliberately LOOSE: they catch order-of-magnitude regressions (an
 * accidental O(n^2), a per-file re-parse, an unbounded graph), not small slowdowns, so they stay green on slow CI
 * runners.
 *
 * Observed on the reference machine (AMD Ryzen 7 8845HS, Node 22, Windows; docs/agent-notes/A8-qa.md):
 *   analyzeFiles + view, 1,017 files: 1.3 s alone, 4.0 to 4.6 s inside the full suite with coverage (parallel workers)
 *   runPipeline, same repository:     5.0 to 5.6 s alone, 12.6 to 16.3 s inside the full suite with coverage
 *   buildGraphView, 5,083 files:      54 to 77 ms
 * Bounds (30 s, 90 s, 5 s) are 5x to 65x the worst observed value because CI runners are slower and run with coverage.
 * If a bound trips, measure before relaxing it.
 */
import { describe, expect, it } from 'vitest';
import { generateRepo } from '../../scripts/bench/generateRepo';
import { analyzeFiles, buildGraphView, initCodeAnalysis } from '../../server/engine/analysis';
import { newAnalysis, runPipeline } from '../../server/engine/pipeline';
import type { RepoSource, SourceFile } from '../../server/engine/source';

const LANG: Record<string, string> = { ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', py: 'Python' };

function asRepoSource(files: { path: string; text: string }[]): RepoSource {
  const code: SourceFile[] = [];
  const manifests: { path: string; text: string }[] = [];
  const other = new Map<string, string>();
  for (const f of files) {
    const ext = f.path.split('.').pop() ?? '';
    if (/(^|\/)package\.json$/.test(f.path)) manifests.push(f);
    if (LANG[ext]) code.push({ path: f.path, text: f.text, language: LANG[ext], isTest: /\.test\.|(^|\/)tests?\//.test(f.path) });
    else other.set(f.path, f.text);
  }
  return {
    root: '/synthetic',
    commit: 'synthetic',
    branch: 'main',
    files: code,
    skipped: {},
    manifests,
    readText: async p => other.get(p) ?? null,
    cleanup: async () => {},
  };
}

describe('performance guards (loose bounds)', () => {
  it('static analysis of a ~1,000-file synthetic repository finishes in under 30 s', async () => {
    const repo = generateRepo({ files: 1000, seed: 42 });
    await initCodeAnalysis();
    const t0 = performance.now();
    const result = analyzeFiles(repo.files);
    const view = buildGraphView(result, { maxNodes: 300 });
    const ms = performance.now() - t0;
    expect(result.files.length).toBeGreaterThan(900);
    expect(result.metrics.cycles.length).toBeGreaterThanOrEqual(1);
    expect(view.nodes.length).toBeLessThanOrEqual(300);
    console.log(`[perf] analyzeFiles + view, ${result.files.length} files: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(30_000);
  }, 90_000);

  it('the full pipeline (no model, no network) on the same repository finishes in under 90 s', async () => {
    const repo = generateRepo({ files: 1000, seed: 42 });
    const a = newAnalysis('synthetic/repo', 'main', 'fixture');
    const offline = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    const t0 = performance.now();
    const run = await runPipeline(a, {
      load: async () => asRepoSource(repo.files),
      save: async () => {},
      emit: () => {},
      fetchImpl: offline,
    });
    const ms = performance.now() - t0;
    expect(run.error).toBeUndefined();
    expect(a.status).toBe('done');
    expect(a.graph!.nodes.length).toBeGreaterThan(900);
    console.log(`[perf] runPipeline, ${a.graph!.nodes.length} graph nodes: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(90_000);
  }, 180_000);

  it('the graph view stays capped at 300 nodes for a ~5,000-file repository, in under 5 s', async () => {
    const repo = generateRepo({ files: 5000, seed: 7 });
    await initCodeAnalysis();
    const result = analyzeFiles(repo.files);
    const t0 = performance.now();
    const view = buildGraphView(result, { maxNodes: 300 });
    const ms = performance.now() - t0;
    expect(view.nodes.length).toBeLessThanOrEqual(300);
    expect(view.truncated).toBe(true);
    console.log(`[perf] buildGraphView, ${result.files.length} files: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(5_000);
  }, 120_000);
});
