// Server-side graph view for the UI (audit R-8): a pure function that caps the number of nodes, aggregates directories into
// clusters, supports expand / focus / query / layer filters and reports what was left out so the UI can say "showing 300 of 5,000".
import type { Certainty, CodeAnalysisResult, FileFacts, ParserKind } from '../../contracts/analysis';

export interface GraphViewOptions {
  /** Hard cap on returned nodes (files + clusters + externals). Default 300. */
  maxNodes?: number;
  /** Hard cap on returned edges (highest weight kept). Default 3000. */
  maxEdges?: number;
  /** Return the neighbourhood (importers and importees) of this file path. */
  focus?: string;
  /** Cluster id(s) (`dir:<path>`) to replace by their children. Ancestors are expanded as needed. */
  expand?: string | string[];
  /** Add external package nodes (top packages by usage, at most 20% of the node budget). */
  includeExternal?: boolean;
  /** Case-insensitive substring filter on file paths. */
  query?: string;
  /** Optional layer tags per file path (computed elsewhere) and an optional allow-list of layers. */
  layers?: Record<string, string>;
  layerFilter?: string[];
}

export interface GraphViewNode {
  id: string;
  kind: 'file' | 'cluster' | 'external';
  label: string;
  /** File path, or directory path for clusters. */
  path?: string;
  /** Files represented: 1 for a file, N for a cluster, 0 for an external package. */
  fileCount: number;
  loc: number;
  inCycle: boolean;
  /** For clusters: number of member files that sit in a cycle. */
  cycleFileCount: number;
  /** Worst certainty among the edges touching this node ('resolved' when it has none). */
  certainty: Certainty;
  language?: string;
  parser?: ParserKind;
  layer?: string;
  /** Externals only: number of files that import the package. */
  usedBy?: number;
}

export interface GraphViewEdge {
  from: string;
  to: string;
  /** Number of underlying import edges aggregated into this one. */
  weight: number;
  /** Worst certainty among the aggregated edges. */
  certainty: Certainty;
  /** True only when every aggregated import is type-only. */
  typeOnly: boolean;
  /** True when at least one underlying runtime edge lies inside an import cycle. */
  inCycle: boolean;
}

export interface GraphView {
  nodes: GraphViewNode[];
  edges: GraphViewEdge[];
  /** True when the view is not a complete file-level graph (clustered, or something was dropped). */
  truncated: boolean;
  /** True when directories were aggregated into clusters. */
  aggregated: boolean;
  counts: {
    totalFiles: number;
    totalEdges: number;
    shownNodes: number;
    shownEdges: number;
    /** Files represented by a node (individually or inside a cluster). */
    shownFiles: number;
    droppedFiles: number;
    droppedEdges: number;
  };
  focus?: { path: string; found: boolean };
  cycleCount: number;
}

const RANK: Record<Certainty, number> = { resolved: 0, heuristic: 1, unresolved: 2 };
const worst = (a: Certainty, b: Certainty): Certainty => (RANK[b] > RANK[a] ? b : a);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

interface DirInfo {
  files: string[];
  subdirs: string[];
  total: number;
}

type Item = { type: 'dir'; path: string } | { type: 'file'; path: string };

const clusterId = (dir: string): string => `dir:${dir}`;

export function buildGraphView(result: CodeAnalysisResult, options: GraphViewOptions = {}): GraphView {
  const maxNodes = Math.max(1, Math.floor(options.maxNodes ?? 300));
  const maxEdges = Math.max(1, Math.floor(options.maxEdges ?? 3000));
  const byPath = new Map<string, FileFacts>();
  for (const f of result.files) byPath.set(f.path, f);
  const sccOf = new Map<string, number>();
  result.metrics.cycles.forEach((c, i) => c.forEach(p => sccOf.set(p, i)));

  const totalFiles = result.files.length;
  const internal = result.edges.filter(e => e.to !== null);
  const totalEdges = new Set(internal.filter(e => e.to !== e.from).map(e => `${e.from}\u0000${e.to}`)).size;
  const view = (
    nodes: GraphViewNode[],
    edges: GraphViewEdge[],
    extra: Partial<GraphView> & { dropped: number; droppedEdges: number; aggregated: boolean },
  ): GraphView => {
    const shownFiles = nodes.reduce((n, x) => n + x.fileCount, 0);
    return {
      nodes,
      edges,
      truncated: extra.aggregated || extra.dropped > 0 || extra.droppedEdges > 0 || (extra.truncated ?? false),
      aggregated: extra.aggregated,
      counts: {
        totalFiles,
        totalEdges,
        shownNodes: nodes.length,
        shownEdges: edges.length,
        shownFiles,
        droppedFiles: extra.dropped,
        droppedEdges: extra.droppedEdges,
      },
      ...(extra.focus ? { focus: extra.focus } : {}),
      cycleCount: result.metrics.cycles.length,
    };
  };

  // ---- candidate files after filters
  const q = options.query?.trim().toLowerCase();
  const allow = options.layerFilter && options.layerFilter.length ? new Set(options.layerFilter) : null;
  const keep = (f: FileFacts): boolean => (!q || f.path.toLowerCase().includes(q)) && (!allow || allow.has(options.layers?.[f.path] ?? ''));

  const fileNode = (f: FileFacts): GraphViewNode => ({
    id: f.path,
    kind: 'file',
    label: baseName(f.path),
    path: f.path,
    fileCount: 1,
    loc: f.loc,
    inCycle: sccOf.has(f.path),
    cycleFileCount: sccOf.has(f.path) ? 1 : 0,
    certainty: 'resolved',
    language: f.language,
    parser: f.parser,
    ...(options.layers?.[f.path] ? { layer: options.layers[f.path] } : {}),
  });

  // ---- external nodes helper
  const externalUsage = new Map(result.externalPackages.map(p => [p.name, p.usedBy]));
  const externalBudget = (): number =>
    options.includeExternal ? Math.min(Math.ceil(maxNodes * 0.2), 20, result.externalPackages.length) : 0;

  // ---- focus mode
  if (options.focus !== undefined) {
    const focusPath = options.focus;
    if (!byPath.has(focusPath))
      return view([], [], { dropped: 0, droppedEdges: 0, aggregated: false, focus: { path: focusPath, found: false } });
    const weights = new Map<string, number>();
    for (const e of internal) {
      if (e.to === e.from) continue;
      if (e.from === focusPath && e.to) weights.set(e.to, (weights.get(e.to) ?? 0) + 1);
      else if (e.to === focusPath) weights.set(e.from, (weights.get(e.from) ?? 0) + 1);
    }
    const neighbours = [...weights].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).map(x => x[0]);
    const extB = options.includeExternal ? Math.min(externalBudget(), Math.max(0, maxNodes - 1)) : 0;
    const room = Math.max(0, maxNodes - 1 - extB);
    const chosen = [focusPath, ...neighbours.slice(0, room)];
    const droppedFiles = Math.max(0, neighbours.length - room);
    const ids = new Set(chosen);
    const nodes = chosen.map(p => fileNode(byPath.get(p) as FileFacts));
    const { edges, droppedEdges } = aggregateEdges(internal, p => (ids.has(p) ? p : null), sccOf, maxEdges);
    if (options.includeExternal) {
      const ext = new Map<string, number>();
      for (const e of result.edges) if (e.from === focusPath && e.external !== null) ext.set(e.external, (ext.get(e.external) ?? 0) + 1);
      for (const [name, w] of [...ext].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, extB)) {
        nodes.push({
          id: `ext:${name}`,
          kind: 'external',
          label: name,
          fileCount: 0,
          loc: 0,
          inCycle: false,
          cycleFileCount: 0,
          certainty: 'resolved',
          usedBy: externalUsage.get(name) ?? 0,
        });
        edges.push({ from: focusPath, to: `ext:${name}`, weight: w, certainty: 'resolved', typeOnly: false, inCycle: false });
      }
    }
    finishNodeCertainty(nodes, edges);
    return view(sortNodes(nodes), sortEdges(edges), {
      dropped: droppedFiles,
      droppedEdges,
      aggregated: false,
      focus: { path: focusPath, found: true },
    });
  }

  const files = result.files.filter(keep);
  const extBudget = externalBudget();
  const fileBudget = Math.max(1, maxNodes - extBudget);

  let items: Item[];
  let aggregated = false;
  let droppedFiles = 0;
  if (files.length <= fileBudget) {
    items = files.map(f => ({ type: 'file', path: f.path }));
  } else {
    aggregated = true;
    // Directory tree over the candidate files.
    const dirs = new Map<string, DirInfo>();
    const ensure = (d: string): DirInfo => {
      let info = dirs.get(d);
      if (!info) dirs.set(d, (info = { files: [], subdirs: [], total: 0 }));
      return info;
    };
    ensure('');
    for (const f of files) {
      let d = dirOf(f.path);
      ensure(d).files.push(f.path);
      for (;;) {
        const info = ensure(d);
        info.total++;
        if (d === '') break;
        const parent = dirOf(d);
        const pInfo = ensure(parent);
        if (!pInfo.subdirs.includes(d)) pInfo.subdirs.push(d);
        d = parent;
      }
    }
    for (const info of dirs.values()) {
      info.subdirs.sort(cmp);
      info.files.sort(cmp);
    }
    const dirItems = new Set<string>();
    const fileItems = new Set<string>();
    const split = (d: string): void => {
      dirItems.delete(d);
      const info = dirs.get(d);
      if (!info) return;
      for (const s of info.subdirs) dirItems.add(s);
      for (const f of info.files) fileItems.add(f);
    };
    const root = dirs.get('') as DirInfo;
    for (const s of root.subdirs) dirItems.add(s);
    for (const f of root.files) fileItems.add(f);
    // Greedy refinement: split the largest cluster whose children still fit in the budget.
    for (;;) {
      const count = dirItems.size + fileItems.size;
      const candidates = [...dirItems].sort((a, b) => (dirs.get(b)?.total ?? 0) - (dirs.get(a)?.total ?? 0) || cmp(a, b));
      const next = candidates.find(d => {
        const info = dirs.get(d) as DirInfo;
        return count - 1 + info.subdirs.length + info.files.length <= fileBudget;
      });
      if (next === undefined) break;
      split(next);
    }
    // Explicit expansion (ancestors first), possibly exceeding the budget; trimmed below.
    const expand = options.expand === undefined ? [] : Array.isArray(options.expand) ? options.expand : [options.expand];
    for (const id of [...expand].sort(cmp)) {
      if (!id.startsWith('dir:')) continue;
      const target = id.slice(4);
      const chain: string[] = [];
      for (let d = target; d !== ''; d = dirOf(d)) chain.unshift(d);
      for (const d of chain) {
        if (!dirs.has(d)) break;
        if (dirItems.has(d)) split(d);
      }
    }
    items = [...dirItems].map(d => ({ type: 'dir', path: d }) as Item).concat([...fileItems].map(f => ({ type: 'file', path: f }) as Item));
    if (items.length > fileBudget) {
      const weight = (it: Item): number => (it.type === 'dir' ? ((dirs.get(it.path)?.total ?? 0) as number) : 1);
      items.sort((a, b) => weight(b) - weight(a) || cmp(a.path, b.path));
      for (const dropped of items.slice(fileBudget)) droppedFiles += weight(dropped);
      items = items.slice(0, fileBudget);
    }
  }

  // ---- nodes + membership
  const nodes: GraphViewNode[] = [];
  const clusterDirs = new Set<string>();
  const fileSet = new Set<string>();
  const members = new Map<string, FileFacts[]>();
  for (const it of items) {
    if (it.type === 'dir') {
      clusterDirs.add(it.path);
      members.set(it.path, []);
    } else fileSet.add(it.path);
  }
  const owner = (p: string): string | null => {
    if (fileSet.has(p)) return p;
    for (let d = dirOf(p); ; d = dirOf(d)) {
      if (clusterDirs.has(d)) return clusterId(d);
      if (d === '') return null;
    }
  };
  for (const f of files) {
    const o = owner(f.path);
    if (o && o.startsWith('dir:') && !fileSet.has(f.path)) members.get(o.slice(4))?.push(f);
  }
  for (const it of items) {
    if (it.type === 'file') nodes.push(fileNode(byPath.get(it.path) as FileFacts));
    else {
      const ms = members.get(it.path) ?? [];
      const cycleFiles = ms.filter(m => sccOf.has(m.path)).length;
      nodes.push({
        id: clusterId(it.path),
        kind: 'cluster',
        label: `${it.path}/`,
        path: it.path,
        fileCount: ms.length,
        loc: ms.reduce((n, m) => n + m.loc, 0),
        inCycle: cycleFiles > 0,
        cycleFileCount: cycleFiles,
        certainty: 'resolved',
      });
    }
  }
  const candidateSet = new Set(files.map(f => f.path));
  const { edges, droppedEdges } = aggregateEdges(
    internal.filter(e => e.to !== null && candidateSet.has(e.from) && candidateSet.has(e.to)),
    owner,
    sccOf,
    maxEdges,
  );

  if (extBudget > 0) {
    const top = result.externalPackages.slice(0, extBudget);
    const topSet = new Set(top.map(p => p.name));
    const agg = new Map<string, { weight: number; certainty: Certainty }>();
    for (const e of result.edges) {
      if (e.external === null || !topSet.has(e.external) || !candidateSet.has(e.from)) continue;
      const o = owner(e.from);
      if (!o) continue;
      const key = `${o}\u0000${e.external}`;
      const cur = agg.get(key) ?? { weight: 0, certainty: 'resolved' as Certainty };
      agg.set(key, { weight: cur.weight + 1, certainty: worst(cur.certainty, e.certainty) });
    }
    for (const p of top)
      nodes.push({
        id: `ext:${p.name}`,
        kind: 'external',
        label: p.name,
        fileCount: 0,
        loc: 0,
        inCycle: false,
        cycleFileCount: 0,
        certainty: 'resolved',
        usedBy: p.usedBy,
      });
    for (const [key, v] of agg) {
      const [from, name] = key.split('\u0000');
      edges.push({ from, to: `ext:${name}`, weight: v.weight, certainty: v.certainty, typeOnly: false, inCycle: false });
    }
  }
  finishNodeCertainty(nodes, edges);
  return view(sortNodes(nodes), sortEdges(edges), { dropped: droppedFiles, droppedEdges, aggregated });
}

function sortNodes(nodes: GraphViewNode[]): GraphViewNode[] {
  const order = { cluster: 0, file: 1, external: 2 } as const;
  return nodes.sort((a, b) => order[a.kind] - order[b.kind] || cmp(a.id, b.id));
}

function sortEdges(edges: GraphViewEdge[]): GraphViewEdge[] {
  return edges.sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to));
}

function finishNodeCertainty(nodes: GraphViewNode[], edges: GraphViewEdge[]): void {
  const by = new Map(nodes.map(n => [n.id, n]));
  for (const e of edges) {
    for (const id of [e.from, e.to]) {
      const n = by.get(id);
      if (n) n.certainty = worst(n.certainty, e.certainty);
    }
  }
}

function aggregateEdges(
  internal: readonly { from: string; to: string | null; certainty: Certainty; typeOnly: boolean }[],
  nodeOf: (path: string) => string | null,
  sccOf: ReadonlyMap<string, number>,
  maxEdges: number,
): { edges: GraphViewEdge[]; droppedEdges: number } {
  const agg = new Map<string, GraphViewEdge>();
  for (const e of internal) {
    if (e.to === null) continue;
    const a = nodeOf(e.from);
    const b = nodeOf(e.to);
    if (a === null || b === null || a === b) continue;
    const key = `${a}\u0000${b}`;
    const sa = sccOf.get(e.from);
    const inCycle = !e.typeOnly && sa !== undefined && sa === sccOf.get(e.to);
    const cur = agg.get(key);
    if (cur) {
      cur.weight++;
      cur.certainty = worst(cur.certainty, e.certainty);
      cur.typeOnly = cur.typeOnly && e.typeOnly;
      cur.inCycle = cur.inCycle || inCycle;
    } else agg.set(key, { from: a, to: b, weight: 1, certainty: e.certainty, typeOnly: e.typeOnly, inCycle });
  }
  const all = [...agg.values()].sort((x, y) => y.weight - x.weight || cmp(x.from, y.from) || cmp(x.to, y.to));
  return { edges: all.slice(0, maxEdges), droppedEdges: Math.max(0, all.length - maxEdges) };
}
