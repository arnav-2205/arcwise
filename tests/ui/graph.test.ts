import { describe, expect, it } from 'vitest';
import { aggregateEdges, ancestorClusters, clusterFiles, isClusterId, revealClusters } from '../../components/graph/cluster';
import { cycleNodeSet, findCycles, isCycleEdge } from '../../components/graph/cycles';
import { applyFilters, facetCounts, itemsContaining, moveActive, NO_FILTERS, searchFiles, toggleValue } from '../../components/graph/query';
import { bannerText, buildMapView, clusterStyle } from '../../components/graph/view';
import { contrastRatio, CYCLE_COLOR, MAP_BG, UNCERTAIN_EDGE } from '../../components/graph/colors';
import type { GNode } from '../../components/graphTypes';

/** n files spread over `dirs` top-level folders, each with `sub` sub-folders. */
function repo(n: number, dirs = 10, sub = 5): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(`d${i % dirs}/s${Math.floor(i / dirs) % sub}/f${i}.ts`);
  return out;
}

describe('clusterFiles', () => {
  it('returns every file when under the cap', () => {
    const r = clusterFiles(['a.ts', 'b/c.ts'], { maxNodes: 10 });
    expect(r.clustered).toBe(false);
    expect(r.items.map(i => i.id)).toEqual(['a.ts', 'b/c.ts']);
  });

  it.each([301, 1000, 5000, 20000])('respects the 300 cap for %i files and accounts for every file', n => {
    const files = repo(n);
    const r = clusterFiles(files, { maxNodes: 300 });
    expect(r.items.length).toBeLessThanOrEqual(300);
    expect(r.clustered).toBe(true);
    const members = r.items.flatMap(i => i.members);
    expect(members.length).toBe(n);
    expect(new Set(members).size).toBe(n);
    for (const f of files) expect(r.ownerOf.get(f)).toBeDefined();
  });

  it('keeps a flat repository under the cap with a loose-files cluster', () => {
    const files = Array.from({ length: 2000 }, (_, i) => `f${i}.ts`);
    const r = clusterFiles(files, { maxNodes: 300 });
    expect(r.items.length).toBeLessThanOrEqual(300);
    expect(r.items.some(i => i.id === 'dir:*')).toBe(true);
  });

  it('is deterministic regardless of input order', () => {
    const files = repo(800);
    const a = clusterFiles(files, { maxNodes: 100 });
    const b = clusterFiles([...files].reverse(), { maxNodes: 100 });
    expect(a.items.map(i => i.id)).toEqual(b.items.map(i => i.id));
  });

  it('expands a cluster on request (and its ancestors), refusing when over the hard cap', () => {
    const files = repo(1000);
    const base = clusterFiles(files, { maxNodes: 20 });
    const cluster = base.items.find(i => i.kind === 'cluster')!;
    const opened = clusterFiles(files, { maxNodes: 20, expand: [cluster.id] });
    expect(opened.items.some(i => i.id === cluster.id)).toBe(false);
    // a deep path: ancestors open too
    const deep = clusterFiles(files, { maxNodes: 20, expand: revealClusters('d3/s1/f13.ts') });
    expect(deep.ownerOf.get('d3/s1/f13.ts')).toBe('d3/s1/f13.ts');
    // flat folder of 2000 files cannot be opened under a hard cap of 40
    const flat = Array.from({ length: 2000 }, (_, i) => `big/f${i}.ts`).concat(['x/a.ts', 'x/b.ts']);
    const refused = clusterFiles(flat, { maxNodes: 20, hardCap: 40, expand: ['dir:big/*'] });
    expect(refused.refused).toContain('dir:big/*');
    expect(refused.items.length).toBeLessThanOrEqual(40);
  });

  it('lists ancestor clusters outermost first', () => {
    expect(ancestorClusters('a/b/c.ts')).toEqual(['dir:a', 'dir:a/b']);
    expect(ancestorClusters('c.ts')).toEqual([]);
    expect(isClusterId('dir:a')).toBe(true);
  });
});

describe('aggregateEdges', () => {
  it('folds edges per item pair with weight, worst certainty and cycle flag', () => {
    const owner = new Map([
      ['a/1.ts', 'dir:a'],
      ['a/2.ts', 'dir:a'],
      ['b/1.ts', 'dir:b'],
    ]);
    const { edges } = aggregateEdges(
      [
        { from: 'a/1.ts', to: 'b/1.ts', certainty: 'resolved' },
        { from: 'a/2.ts', to: 'b/1.ts', certainty: 'heuristic' },
        { from: 'a/1.ts', to: 'a/2.ts' }, // inside one cluster: dropped
      ],
      owner,
      e => e.from === 'a/2.ts',
    );
    expect(edges).toEqual([{ from: 'dir:a', to: 'dir:b', weight: 2, certainty: 'heuristic', cycle: true, typeOnly: false }]);
  });

  it('caps edges and keeps cycle edges first', () => {
    const owner = new Map(Array.from({ length: 50 }, (_, i) => [`f${i}`, `f${i}`] as [string, string]));
    const edges = Array.from({ length: 49 }, (_, i) => ({ from: `f${i}`, to: `f${i + 1}` }));
    const r = aggregateEdges(edges, owner, e => e.from === 'f40', 10);
    expect(r.edges.length).toBe(10);
    expect(r.dropped).toBe(39);
    expect(r.edges.some(e => e.cycle)).toBe(true);
  });
});

describe('cycles', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'c', to: 'a' },
    { from: 'c', to: 'd' },
    { from: 'd', to: 'e', typeOnly: true },
    { from: 'e', to: 'd' },
  ];
  it('finds runtime cycles and ignores type-only loops', () => {
    const info = findCycles(ids, edges);
    expect([...info.nodes].sort()).toEqual(['a', 'b', 'c']);
    expect(info.count).toBe(1);
    expect(isCycleEdge({ from: 'a', to: 'b' }, info)).toBe(true);
    expect(isCycleEdge({ from: 'c', to: 'd' }, info)).toBe(false);
  });
  it('treats a self import as a cycle', () => {
    expect(findCycles(['x'], [{ from: 'x', to: 'x' }]).nodes.has('x')).toBe(true);
  });
  it('prefers the server flag when present', () => {
    const info = findCycles(ids, edges);
    expect(
      cycleNodeSet(
        [
          { id: 'a', inCycle: false },
          { id: 'd', inCycle: true },
        ],
        info,
      ),
    ).toEqual(new Set(['d']));
    expect(cycleNodeSet([{ id: 'a' }], info)).toEqual(info.nodes);
  });
  it('handles a 20,000-file chain without recursion', () => {
    const n = 20000;
    const chain = Array.from({ length: n }, (_, i) => `f${i}`);
    const e = chain.map((id, i) => ({ from: id, to: chain[(i + 1) % n] }));
    expect(findCycles(chain, e).nodes.size).toBe(n);
  });
});

describe('filters and search', () => {
  const files = [
    { id: 'src/auth/login.ts', name: 'login.ts', layer: 'service', language: 'TypeScript' },
    { id: 'src/ui/Login.tsx', name: 'Login.tsx', layer: 'interface', language: 'TypeScript' },
    { id: 'app/models/user.py', name: 'user.py', layer: 'data', language: 'Python' },
    { id: 'src/authz/policy.ts', name: 'policy.ts', layer: 'service', language: 'TypeScript' },
  ];
  it('filters by layer, language and cycles', () => {
    expect(applyFilters(files, NO_FILTERS, new Set()).length).toBe(4);
    expect(applyFilters(files, { ...NO_FILTERS, layers: ['service'] }, new Set()).map(f => f.id)).toEqual([
      'src/auth/login.ts',
      'src/authz/policy.ts',
    ]);
    expect(applyFilters(files, { ...NO_FILTERS, languages: ['Python'] }, new Set()).length).toBe(1);
    expect(applyFilters(files, { ...NO_FILTERS, onlyCycles: true }, new Set(['src/ui/Login.tsx'])).map(f => f.id)).toEqual([
      'src/ui/Login.tsx',
    ]);
  });
  it('counts facets, most common first', () => {
    expect(facetCounts(files, 'language')).toEqual([
      { value: 'TypeScript', count: 3 },
      { value: 'Python', count: 1 },
    ]);
    expect(toggleValue(['a'], 'a')).toEqual([]);
    expect(toggleValue(['a'], 'b')).toEqual(['a', 'b']);
  });
  it('ranks exact name, then prefix, then path matches', () => {
    expect(searchFiles(files, 'login.ts').map(h => h.id)[0]).toBe('src/auth/login.ts');
    expect(searchFiles(files, 'LOGIN').map(h => h.id)).toEqual(['src/ui/Login.tsx', 'src/auth/login.ts']);
    expect(searchFiles(files, 'auth').map(h => h.id)).toEqual(['src/auth/login.ts', 'src/authz/policy.ts']);
    expect(searchFiles(files, 'models user').map(h => h.id)).toEqual(['app/models/user.py']);
    expect(searchFiles(files, '   ')).toEqual([]);
  });
  it('maps matches to the clusters that hold them', () => {
    const owner = new Map([
      ['a/x.ts', 'dir:a'],
      ['b.ts', 'b.ts'],
    ]);
    expect(itemsContaining(['a/x.ts', 'b.ts', 'missing'], owner)).toEqual(new Set(['dir:a', 'b.ts']));
  });
  it('moves the active option with the keyboard', () => {
    expect(moveActive(-1, 3, 'ArrowDown')).toBe(0);
    expect(moveActive(2, 3, 'ArrowDown')).toBe(0);
    expect(moveActive(0, 3, 'ArrowUp')).toBe(2);
    expect(moveActive(1, 3, 'End')).toBe(2);
    expect(moveActive(1, 0, 'ArrowDown')).toBe(-1);
  });
});

describe('buildMapView', () => {
  const style = (id: string, over: Partial<GNode> = {}): GNode => ({
    id,
    label: id,
    layer: 'service',
    color: '#C9CDBF',
    size: 0.2,
    ...over,
  });
  it('clusters a large graph, marks cycles and uncertain edges, and says so in the banner', () => {
    const ids = repo(1200);
    const nodes = ids.map(id => ({ id, name: id.split('/').pop()!, layer: 'service', language: 'TypeScript' }));
    const edges = [
      { from: ids[0], to: ids[1], certainty: 'heuristic' as const },
      { from: ids[1], to: ids[0] },
    ];
    const v = buildMapView(nodes, edges, new Map(ids.map(id => [id, style(id)])), { filters: NO_FILTERS, maxNodes: 300 });
    expect(v.nodes.length).toBeLessThanOrEqual(300);
    expect(v.clustered).toBe(true);
    expect(v.counts.shownFiles + v.counts.clusteredFiles).toBe(1200);
    expect(v.cycles.files).toEqual(new Set([ids[0], ids[1]]));
    expect(v.nodes.filter(n => n.cycle).length).toBeGreaterThan(0);
    const text = bannerText(v.counts, false)!;
    expect(text).toMatch(/^Showing \d+ of 1,200 files individually/);
    expect(text).toContain('(clustered)');
  });
  it('has no banner when everything is drawn', () => {
    const v = buildMapView([{ id: 'a.ts', name: 'a.ts', layer: 'service', language: 'TypeScript' }], [], new Map(), {
      filters: NO_FILTERS,
    });
    expect(bannerText(v.counts, false)).toBeNull();
    expect(v.nodes[0].kind).toBe('file');
  });
  it('mentions filtering in the banner', () => {
    const nodes = [
      { id: 'a.ts', name: 'a.ts', layer: 'service', language: 'TypeScript' },
      { id: 'b.py', name: 'b.py', layer: 'data', language: 'Python' },
    ];
    const v = buildMapView(nodes, [], new Map(), { filters: { ...NO_FILTERS, languages: ['Python'] } });
    expect(bannerText(v.counts, true)).toBe('1 of 2 files match the filters.');
  });
  it('styles a cluster from its non-dim members', () => {
    const s = clusterStyle([
      style('a', { color: '#111111', dim: true }),
      style('b', { color: '#222222' }),
      style('c', { color: '#222222' }),
    ]);
    expect(s).toMatchObject({ color: '#222222', dim: false });
    expect(clusterStyle([style('a', { dim: true })]).dim).toBe(true);
  });
});

describe('new map colours', () => {
  it('meet 3:1 non-text contrast on the map background', () => {
    expect(contrastRatio(CYCLE_COLOR, MAP_BG)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(UNCERTAIN_EDGE, MAP_BG)).toBeGreaterThanOrEqual(3);
  });
  it('banner text colours meet 4.5:1 on the glass background', () => {
    // .map-banner/.graph-results text on rgba(46,49,43,.82+) over the map: worst case is the opaque glass colour
    expect(contrastRatio('#E9ECE3', '#2E312B')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#B9BFAD', '#2E312B')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#EBC877', '#2E312B')).toBeGreaterThanOrEqual(4.5);
  });
});
