import { describe, expect, it } from 'vitest';
import type { CodeAnalysisResult, DependencyEdge, FileFacts } from '../../server/contracts/analysis';
import { generateRepo } from '../../scripts/bench/generateRepo';
import { analyzeFiles } from '../../server/engine/analysis/analyze';
import { buildGraphView } from '../../server/engine/analysis/graphView';

function file(path: string): FileFacts {
  return {
    path,
    language: 'typescript',
    parser: 'typescript-ast',
    loc: 10,
    imports: [],
    exports: [],
    symbols: [],
    calls: [],
    parseErrors: 0,
  };
}

function edge(from: string, to: string | null, extra: Partial<DependencyEdge> = {}): DependencyEdge {
  return { from, to, specifier: to ?? 'x', kind: 'import', certainty: 'resolved', external: null, typeOnly: false, line: 1, ...extra };
}

function result(paths: string[], edges: DependencyEdge[], cycles: string[][] = []): CodeAnalysisResult {
  const ext = new Map<string, Set<string>>();
  for (const e of edges) if (e.external) (ext.get(e.external) ?? ext.set(e.external, new Set()).get(e.external)!).add(e.from);
  return {
    files: paths.map(file),
    edges,
    externalPackages: [...ext]
      .map(([name, s]) => ({ name, usedBy: s.size }))
      .sort((a, b) => b.usedBy - a.usedBy || (a.name < b.name ? -1 : 1)),
    workspaces: [],
    metrics: {
      fileCount: paths.length,
      parsedFileCount: paths.length,
      skippedFileCount: 0,
      internalEdgeCount: edges.filter(e => e.to).length,
      externalPackageCount: ext.size,
      unresolvedImportCount: 0,
      heuristicEdgeCount: 0,
      cycles,
      maxFanIn: null,
      maxFanOut: null,
      parserCounts: { 'typescript-ast': paths.length, 'tree-sitter': 0, heuristic: 0, none: 0 },
    },
  };
}

/** 20 dirs x 25 files = 500 files; each file imports the same-numbered file of the next dir, plus one cross-package edge. */
function bigRepo(): CodeAnalysisResult {
  const paths: string[] = [];
  const edges: DependencyEdge[] = [];
  for (let d = 0; d < 20; d++)
    for (let i = 0; i < 25; i++) paths.push(`src/pkg${String(d).padStart(2, '0')}/f${String(i).padStart(2, '0')}.ts`);
  for (let d = 0; d < 19; d++)
    for (let i = 0; i < 25; i++) {
      const from = `src/pkg${String(d).padStart(2, '0')}/f${String(i).padStart(2, '0')}.ts`;
      edges.push(
        edge(from, `src/pkg${String(d + 1).padStart(2, '0')}/f${String(i).padStart(2, '0')}.ts`, i === 0 ? { certainty: 'heuristic' } : {}),
      );
      if (i === 1) edges.push(edge(from, null, { external: 'react', specifier: 'react' }));
    }
  return result(paths, edges, [['src/pkg00/f00.ts', 'src/pkg01/f00.ts']]);
}

describe('buildGraphView', () => {
  it('returns every file as a node when under the cap (not truncated, not aggregated)', () => {
    const r = result(['a.ts', 'b.ts', 'c.ts'], [edge('a.ts', 'b.ts'), edge('b.ts', 'c.ts'), edge('a.ts', 'b.ts')]);
    const v = buildGraphView(r);
    expect(v.nodes.map(n => [n.id, n.kind])).toEqual([
      ['a.ts', 'file'],
      ['b.ts', 'file'],
      ['c.ts', 'file'],
    ]);
    expect(v.edges).toMatchObject([
      { from: 'a.ts', to: 'b.ts', weight: 2 },
      { from: 'b.ts', to: 'c.ts', weight: 1 },
    ]);
    expect(v.truncated).toBe(false);
    expect(v.aggregated).toBe(false);
    expect(v.counts).toMatchObject({ totalFiles: 3, shownNodes: 3, shownFiles: 3, droppedFiles: 0, totalEdges: 2 });
  });

  it('never exceeds maxNodes and reports what it shows (500 files, cap 40)', () => {
    const v = buildGraphView(bigRepo(), { maxNodes: 40 });
    expect(v.nodes.length).toBeLessThanOrEqual(40);
    expect(v.aggregated).toBe(true);
    expect(v.truncated).toBe(true);
    expect(v.counts.totalFiles).toBe(500);
    expect(v.counts.shownFiles).toBe(500); // clusters cover everything
    expect(v.counts.droppedFiles).toBe(0);
    const ids = new Set(v.nodes.map(n => n.id));
    for (const e of v.edges) expect([ids.has(e.from), ids.has(e.to)]).toEqual([true, true]);
  });

  it('the cap holds for every size, including tiny caps and a cap smaller than the number of top-level directories', () => {
    for (const maxNodes of [1, 2, 5, 19, 20, 21, 100, 499, 500, 1000]) {
      const v = buildGraphView(bigRepo(), { maxNodes });
      expect(v.nodes.length).toBeLessThanOrEqual(maxNodes);
    }
    // 20 top-level directories but room for 5: the largest are kept, the rest is reported as dropped
    const wide = result(Array.from({ length: 20 }, (_, d) => `d${String(d).padStart(2, '0')}/f.ts`).concat(['d00/g.ts']), []);
    const tiny = buildGraphView(wide, { maxNodes: 5 });
    expect(tiny.nodes).toHaveLength(5);
    expect(tiny.counts.droppedFiles).toBe(15);
    expect(tiny.nodes.some(n => n.id === 'dir:d00')).toBe(true); // the biggest cluster survives
    expect(tiny.truncated).toBe(true);
    // a single wrapping directory simply stays one cluster
    expect(buildGraphView(bigRepo(), { maxNodes: 5 }).nodes.map(n => n.id)).toEqual(['dir:src']);
  });

  it('cluster nodes carry file counts, loc, aggregated edge weights and the worst certainty', () => {
    const v = buildGraphView(bigRepo(), { maxNodes: 20 });
    const c0 = v.nodes.find(n => n.id === 'dir:src/pkg00');
    expect(c0).toMatchObject({ kind: 'cluster', fileCount: 25, loc: 250, label: 'src/pkg00/' });
    const e = v.edges.find(x => x.from === 'dir:src/pkg00' && x.to === 'dir:src/pkg01');
    expect(e).toMatchObject({ weight: 25, certainty: 'heuristic', typeOnly: false });
    expect(c0?.certainty).toBe('heuristic');
  });

  it('flags cycle membership on files, clusters and edges', () => {
    const v = buildGraphView(bigRepo(), { maxNodes: 20 });
    expect(v.cycleCount).toBe(1);
    expect(v.nodes.find(n => n.id === 'dir:src/pkg00')).toMatchObject({ inCycle: true, cycleFileCount: 1 });
    expect(v.nodes.find(n => n.id === 'dir:src/pkg05')?.inCycle).toBe(false);
    const full = buildGraphView(bigRepo(), { maxNodes: 1000 });
    expect(full.nodes.find(n => n.id === 'src/pkg00/f00.ts')?.inCycle).toBe(true);
  });

  it('expand replaces a cluster by its children and keeps the rest', () => {
    const base = buildGraphView(bigRepo(), { maxNodes: 20 });
    expect(base.nodes.some(n => n.id === 'dir:src/pkg03')).toBe(true);
    const v = buildGraphView(bigRepo(), { maxNodes: 20, expand: 'dir:src/pkg03', maxEdges: 10_000 });
    expect(v.nodes.some(n => n.id === 'dir:src/pkg03')).toBe(false);
    const children = v.nodes.filter(n => n.path?.startsWith('src/pkg03/'));
    expect(children.length).toBeGreaterThan(0);
    expect(v.nodes.some(n => n.id === 'dir:src/pkg04')).toBe(true);
  });

  it('expand also opens ancestors of a deep cluster', () => {
    const paths = Array.from({ length: 40 }, (_, i) => `a/b/c/f${i}.ts`).concat(Array.from({ length: 40 }, (_, i) => `z/f${i}.ts`));
    const v = buildGraphView(result(paths, []), { maxNodes: 4, expand: 'dir:a/b/c' });
    expect(v.nodes.some(n => n.path?.startsWith('a/b/c/f'))).toBe(true);
    // over the cap after an explicit expansion: trimmed, flagged, never above maxNodes
    expect(v.nodes.length).toBeLessThanOrEqual(4);
    expect(v.truncated).toBe(true);
  });

  it('focus returns the file and its importers/importees only', () => {
    const v = buildGraphView(bigRepo(), { focus: 'src/pkg05/f03.ts' });
    expect(v.focus).toEqual({ path: 'src/pkg05/f03.ts', found: true });
    expect(v.nodes.map(n => n.id).sort()).toEqual(['src/pkg04/f03.ts', 'src/pkg05/f03.ts', 'src/pkg06/f03.ts']);
    expect(v.edges.map(e => `${e.from}>${e.to}`).sort()).toEqual([
      'src/pkg04/f03.ts>src/pkg05/f03.ts',
      'src/pkg05/f03.ts>src/pkg06/f03.ts',
    ]);
    expect(v.truncated).toBe(false);
  });

  it('focus respects the node cap and unknown focus paths are reported', () => {
    const star = result(
      ['hub.ts', ...Array.from({ length: 30 }, (_, i) => `n${String(i).padStart(2, '0')}.ts`)],
      Array.from({ length: 30 }, (_, i) => edge('hub.ts', `n${String(i).padStart(2, '0')}.ts`)),
    );
    const v = buildGraphView(star, { focus: 'hub.ts', maxNodes: 10 });
    expect(v.nodes).toHaveLength(10);
    expect(v.truncated).toBe(true);
    expect(v.counts.droppedFiles).toBe(21);
    expect(buildGraphView(star, { focus: 'missing.ts' })).toMatchObject({ nodes: [], edges: [], focus: { found: false } });
  });

  it('query filters files by path (case-insensitive) and keeps only edges between matches', () => {
    const r = result(['a/Foo.ts', 'a/bar.ts', 'b/foo.ts'], [edge('a/Foo.ts', 'b/foo.ts'), edge('a/Foo.ts', 'a/bar.ts')]);
    const v = buildGraphView(r, { query: 'FOO' });
    expect(v.nodes.map(n => n.id)).toEqual(['a/Foo.ts', 'b/foo.ts']);
    expect(v.edges).toHaveLength(1);
  });

  it('layer filter uses the supplied layer tags and tags the nodes', () => {
    const r = result(['a.ts', 'b.ts', 'c.ts'], [edge('a.ts', 'b.ts'), edge('b.ts', 'c.ts')]);
    const v = buildGraphView(r, { layers: { 'a.ts': 'ui', 'b.ts': 'service', 'c.ts': 'data' }, layerFilter: ['ui', 'service'] });
    expect(v.nodes.map(n => [n.id, n.layer])).toEqual([
      ['a.ts', 'ui'],
      ['b.ts', 'service'],
    ]);
    expect(v.edges).toHaveLength(1);
  });

  it('includeExternal adds package nodes within the cap', () => {
    const v = buildGraphView(bigRepo(), { maxNodes: 30, includeExternal: true });
    const ext = v.nodes.filter(n => n.kind === 'external');
    expect(ext.map(n => n.id)).toEqual(['ext:react']);
    expect(v.nodes.length).toBeLessThanOrEqual(30);
    expect(v.edges.some(e => e.to === 'ext:react' && e.weight > 0)).toBe(true);
    expect(buildGraphView(bigRepo(), { maxNodes: 30 }).nodes.some(n => n.kind === 'external')).toBe(false);
  });

  it('type-only edges stay type-only only when every aggregated import is type-only', () => {
    const r = result(['a/x.ts', 'a/y.ts', 'b/z.ts'], [edge('a/x.ts', 'b/z.ts', { typeOnly: true }), edge('a/y.ts', 'b/z.ts')]);
    const v = buildGraphView(r, { maxNodes: 2 });
    expect(v.edges).toHaveLength(1);
    expect(v.edges[0]).toMatchObject({ weight: 2, typeOnly: false });
  });

  it('is deterministic: same input, same output, regardless of file and edge order', () => {
    const r = bigRepo();
    const shuffled: CodeAnalysisResult = { ...r, files: [...r.files].reverse(), edges: [...r.edges].reverse() };
    expect(buildGraphView(shuffled, { maxNodes: 37 })).toEqual(buildGraphView(r, { maxNodes: 37 }));
  });

  it('caps a generated ~1,500 file repository at 300 nodes, covers every file and keeps cycles visible', () => {
    const r = analyzeFiles(generateRepo({ files: 1500, seed: 3 }).files);
    const v = buildGraphView(r);
    expect(v.nodes.length).toBeLessThanOrEqual(300);
    expect(v.counts.totalFiles).toBe(r.files.length);
    expect(v.aggregated).toBe(true);
    expect(v.nodes.reduce((n, x) => n + x.fileCount, 0)).toBe(r.files.length);
    expect(v.nodes.some(n => n.inCycle)).toBe(true);
    expect(v.nodes.length).toBeGreaterThan(20); // refined well below the top-level directories
  });

  it('handles an empty result', () => {
    expect(buildGraphView(result([], []))).toMatchObject({ nodes: [], edges: [], truncated: false, counts: { totalFiles: 0 } });
  });
});
