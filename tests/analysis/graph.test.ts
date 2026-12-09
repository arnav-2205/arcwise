import { describe, expect, it } from 'vitest';
import { analyzeFiles } from '../../server/engine/analysis/analyze';
import { findStronglyConnectedCycles } from '../../server/engine/analysis/graph';
import { generateRepo } from '../../scripts/bench/generateRepo';
import { loadFixture, repo } from './helpers';

const imp = (...targets: string[]): string => targets.map(t => `import './${t}';`).join('\n') + '\n';

describe('cycle detection', () => {
  it('finds a 2-cycle, a 3-cycle and a self import as separate sorted SCCs; acyclic files are excluded', () => {
    const r = analyzeFiles(
      repo({
        'p.ts': imp('q'),
        'q.ts': imp('p'),
        'x.ts': imp('y'),
        'y.ts': imp('z'),
        'z.ts': imp('x'),
        's.ts': imp('s'),
        'leaf.ts': '',
        'user.ts': imp('leaf', 'p'),
      }),
    );
    expect(r.metrics.cycles).toEqual([['p.ts', 'q.ts'], ['s.ts'], ['x.ts', 'y.ts', 'z.ts']]);
  });

  it('excludes type-only edges: a type-only loop is not a runtime cycle, a mixed one is', () => {
    const r = analyzeFiles(
      repo({
        'a.ts': `import type { B } from './b';`,
        'b.ts': `import type { A } from './a';`,
        'c.ts': `import type { D } from './d';`,
        'd.ts': `import { C } from './c';`,
      }),
    );
    expect(r.metrics.cycles).toEqual([]);
    const withRuntime = analyzeFiles(repo({ 'c.ts': `import { D } from './d';`, 'd.ts': `import { C } from './c';` }));
    expect(withRuntime.metrics.cycles).toEqual([['c.ts', 'd.ts']]);
  });

  it('is deterministic regardless of input order', () => {
    const files = repo({ 'b.ts': imp('a'), 'a.ts': imp('b'), 'd.ts': imp('c'), 'c.ts': imp('d') });
    const forward = analyzeFiles(files).metrics.cycles;
    const reversed = analyzeFiles([...files].reverse()).metrics.cycles;
    expect(reversed).toEqual(forward);
    expect(forward).toEqual([
      ['a.ts', 'b.ts'],
      ['c.ts', 'd.ts'],
    ]);
  });

  it('survives a 10,000-file import chain (iterative Tarjan, no stack overflow) and finds the closing cycle', () => {
    const n = 10_000;
    const nodes = Array.from({ length: n }, (_, i) => `f${String(i).padStart(5, '0')}`);
    const chain: [string, string][] = nodes.slice(0, -1).map((p, i) => [p, nodes[i + 1]]);
    expect(findStronglyConnectedCycles(nodes, chain)).toEqual([]);
    const closed = findStronglyConnectedCycles(nodes, [...chain, [nodes[n - 1], nodes[0]]]);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toHaveLength(n);
  });

  it('ignores edges to unknown nodes and duplicate edges', () => {
    expect(
      findStronglyConnectedCycles(
        ['a', 'b'],
        [
          ['a', 'b'],
          ['a', 'b'],
          ['b', 'ghost'],
        ],
      ),
    ).toEqual([]);
  });

  it('fixture: cycles repo (runtime cycles and self import found, type-only loop and leaf not)', () => {
    const r = analyzeFiles(loadFixture('cycles'));
    expect(r.metrics.cycles).toEqual([['src/a.ts', 'src/b.ts', 'src/c.ts'], ['src/self.ts']]);
  });
});

describe('metrics', () => {
  const r = analyzeFiles(
    repo({
      'hub.ts': `import 'react';\nimport './a';\nimport './b';\nimport './nope';\nimport '@/x';`,
      'a.ts': `import './hub';\nimport 'react';\nimport 'lodash';`,
      'b.ts': `import './a';`,
      'bad.ts': 'function (( {',
      'README.md': '# readme',
      'blob.ts': 'x\u0000y',
    }),
  );

  it('counts files, parsed and skipped files and parsers', () => {
    expect(r.metrics).toMatchObject({ fileCount: 6, parsedFileCount: 4, skippedFileCount: 2 });
    expect(r.metrics.parserCounts).toEqual({ 'typescript-ast': 4, 'tree-sitter': 0, heuristic: 0, none: 2 });
  });

  it('counts distinct internal file pairs, unresolved imports, heuristic edges and external packages', () => {
    expect(r.metrics.internalEdgeCount).toBe(4); // hub>a hub>b a>hub b>a
    expect(r.metrics.unresolvedImportCount).toBe(2); // ./nope and @/x
    expect(r.metrics.externalPackageCount).toBe(2);
    expect(r.externalPackages).toEqual([
      { name: 'react', usedBy: 2 },
      { name: 'lodash', usedBy: 1 },
    ]);
  });

  it('reports max fan-in and fan-out with deterministic tie-breaking', () => {
    expect(r.metrics.maxFanIn).toEqual({ path: 'a.ts', count: 2 });
    expect(r.metrics.maxFanOut).toEqual({ path: 'hub.ts', count: 2 });
  });

  it('is null-safe for an empty repository', () => {
    const e = analyzeFiles([]);
    expect(e.metrics).toMatchObject({ fileCount: 0, maxFanIn: null, maxFanOut: null, cycles: [] });
  });
});

describe('synthetic repository generator', () => {
  it('is deterministic per seed and differs across seeds', () => {
    const a = generateRepo({ files: 120, seed: 7 });
    expect(generateRepo({ files: 120, seed: 7 }).files).toEqual(a.files);
    expect(generateRepo({ files: 120, seed: 8 }).files).not.toEqual(a.files);
  });

  it('produces an analysable repo: no unresolved imports, layered, with the planted cycles detected', () => {
    const g = generateRepo({ files: 400, seed: 1 });
    expect(g.files.length).toBeGreaterThan(380);
    const r = analyzeFiles(g.files);
    expect(r.metrics.unresolvedImportCount).toBe(0);
    expect(r.metrics.parsedFileCount).toBe(r.metrics.fileCount);
    expect(g.plantedPairs.length).toBeGreaterThan(0);
    const sccOf = new Map<string, number>();
    r.metrics.cycles.forEach((c, i) => c.forEach(p => sccOf.set(p, i)));
    for (const [a] of g.plantedPairs) expect(sccOf.get(a)).toBeDefined();
    for (const [a, b] of g.plantedPairs) expect(sccOf.get(a)).toBe(sccOf.get(b));
    // no accidental cycles beyond the planted files
    const planted = new Set(g.plantedPairs.flat());
    expect(r.metrics.cycles.flat().every(p => planted.has(p))).toBe(true);
  });
});
