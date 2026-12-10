// Directory clustering for large maps (audit R-8, client side).
// The full graph arrives in `analysis.graph`; drawing thousands of nodes with an O(n^2) layout freezes the page, so
// when the (filtered) file count is above the budget, files are grouped into directory clusters. The algorithm
// mirrors server/engine/analysis/graphView.ts: start from the top-level directories and repeatedly split the
// largest cluster whose children still fit. Clicking a cluster forces it open. Nothing is dropped silently:
// `counts` says how many files are shown individually and how many are inside clusters.

export const CLUSTER_PREFIX = 'dir:';
export const DEFAULT_MAX_NODES = 300;

export interface ViewItem {
  /** File path, or `dir:<path>` for a cluster. */
  id: string;
  kind: 'file' | 'cluster';
  /** Directory path for clusters; the file path for files. */
  path: string;
  /** Files this item stands for (one for a file). */
  members: string[];
}

export interface ClusterResult {
  items: ViewItem[];
  /** Item id for every candidate file. */
  ownerOf: Map<string, string>;
  /** True when at least one cluster is shown. */
  clustered: boolean;
  /** Requested expansions that were not applied because they would exceed the hard cap. */
  refused: string[];
}

interface Dir {
  path: string;
  files: string[];
  subdirs: string[];
  total: number;
}

const parentDir = (p: string) => {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
};

export const clusterId = (dir: string) => CLUSTER_PREFIX + dir;
export const isClusterId = (id: string) => id.startsWith(CLUSTER_PREFIX);
export const clusterPath = (id: string) => id.slice(CLUSTER_PREFIX.length);

/** Cluster ids of every directory above a file, outermost first: `a/b/c.ts` -> [`dir:a`, `dir:a/b`]. */
export function ancestorClusters(file: string): string[] {
  const parts = file.split('/');
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(clusterId(parts.slice(0, i).join('/')));
  return out;
}

/** Everything to open so `file` is drawn on its own: its ancestor folders and its folder's loose-files group. */
export function revealClusters(file: string): string[] {
  const i = file.lastIndexOf('/');
  return [...ancestorClusters(file), clusterId(i < 0 ? '*' : file.slice(0, i) + '/*')];
}

function buildTree(files: readonly string[]): Map<string, Dir> {
  const dirs = new Map<string, Dir>();
  const get = (path: string): Dir => {
    let d = dirs.get(path);
    if (!d) {
      d = { path, files: [], subdirs: [], total: 0 };
      dirs.set(path, d);
      if (path !== '') get(parentDir(path)).subdirs.push(path);
    }
    return d;
  };
  get('');
  for (const f of files) {
    const d = get(parentDir(f));
    d.files.push(f);
  }
  // totals, deepest first
  const order = [...dirs.keys()].sort((a, b) => b.split('/').length - a.split('/').length);
  for (const p of order) {
    const d = dirs.get(p)!;
    d.total += d.files.length;
    if (p !== '') dirs.get(parentDir(p))!.total += d.total;
  }
  for (const d of dirs.values()) {
    d.files.sort();
    d.subdirs.sort();
  }
  return dirs;
}

function collectFiles(dirs: Map<string, Dir>, path: string, out: string[]) {
  const d = dirs.get(path)!;
  for (const f of d.files) out.push(f);
  for (const s of d.subdirs) collectFiles(dirs, s, out);
}

/** Suffix of a "loose files" cluster: the files directly inside a directory that has too many to draw one by one. */
export const LOOSE = '/*';
const looseOf = (path: string) => (path === '' ? '*' : path + LOOSE);
const isLoose = (path: string) => path === '*' || path.endsWith(LOOSE);
const looseDir = (path: string) => (path === '*' ? '' : path.slice(0, -LOOSE.length));

/**
 * Group `files` into at most `maxNodes` items (more only when the user expands clusters, up to `hardCap`).
 * Deterministic: the same input always gives the same items in the same order.
 * A directory with more direct files than half the budget keeps them in a "loose files" cluster (`dir:<path>/*`),
 * so even a flat repository stays within the cap.
 */
export function clusterFiles(
  files: readonly string[],
  opts: { maxNodes?: number; expand?: Iterable<string>; hardCap?: number } = {},
): ClusterResult {
  const maxNodes = Math.max(1, opts.maxNodes ?? DEFAULT_MAX_NODES);
  const hardCap = Math.max(maxNodes, opts.hardCap ?? maxNodes * 2);
  const looseLimit = Math.max(2, Math.floor(maxNodes / 2));
  const sorted = [...new Set(files)].sort();
  const ownerOf = new Map<string, string>();
  if (sorted.length <= maxNodes) {
    const items = sorted.map(f => ({ id: f, kind: 'file' as const, path: f, members: [f] }));
    for (const f of sorted) ownerOf.set(f, f);
    return { items, ownerOf, clustered: false, refused: [] };
  }
  const dirs = buildTree(sorted);

  const fileItem = (f: string): ViewItem => ({ id: f, kind: 'file', path: f, members: [f] });
  const dirItem = (path: string): ViewItem => {
    const members: string[] = [];
    collectFiles(dirs, path, members);
    if (members.length === 1) return fileItem(members[0]);
    return { id: clusterId(path), kind: 'cluster', path, members };
  };
  /** Number of items a cluster opens into, without building them. */
  const childCount = (path: string): number => {
    if (isLoose(path)) return dirs.get(looseDir(path))!.files.length;
    const d = dirs.get(path)!;
    return d.subdirs.length + (d.files.length > looseLimit ? 1 : d.files.length);
  };
  const childrenOf = (path: string): ViewItem[] => {
    if (isLoose(path)) return dirs.get(looseDir(path))!.files.map(fileItem);
    const d = dirs.get(path)!;
    const out = d.subdirs.map(dirItem);
    if (d.files.length > looseLimit)
      out.push({ id: clusterId(looseOf(path)), kind: 'cluster', path: looseOf(path), members: [...d.files] });
    else out.push(...d.files.map(fileItem));
    return out;
  };

  let items = childrenOf('');
  const split = (id: string) => {
    const i = items.findIndex(x => x.id === id);
    if (i < 0 || items[i].kind !== 'cluster') return;
    items = [...items.slice(0, i), ...childrenOf(items[i].path), ...items.slice(i + 1)];
  };
  const wouldBe = (it: ViewItem) => items.length - 1 + childCount(it.path);

  // 1. forced expansions, outermost first so ancestors open before their children
  const refused: string[] = [];
  const wanted = [...new Set(opts.expand ?? [])].filter(isClusterId).sort((a, b) => a.length - b.length);
  for (const id of wanted) {
    const path = clusterPath(id);
    const base = isLoose(path) ? looseDir(path) : path;
    if (!dirs.has(base)) continue;
    const chain = [...(base === '' ? [] : ancestorClusters(base + '/x')), ...(isLoose(path) ? [id] : [])];
    for (const step of chain) {
      const it = items.find(x => x.id === step);
      if (!it || it.kind !== 'cluster') continue;
      if (wouldBe(it) > hardCap) {
        refused.push(id);
        break;
      }
      split(step);
    }
  }

  // 2. greedy refinement: split the largest cluster that still fits the budget
  for (;;) {
    const clusters = items.filter(x => x.kind === 'cluster').sort((a, b) => b.members.length - a.members.length || (a.id < b.id ? -1 : 1));
    const next = clusters.find(c => wouldBe(c) <= maxNodes);
    if (!next) break;
    split(next.id);
  }

  for (const it of items) for (const m of it.members) ownerOf.set(m, it.id);
  return { items, ownerOf, clustered: items.some(x => x.kind === 'cluster'), refused };
}

export type Certainty = 'resolved' | 'heuristic' | 'unresolved';
const CERT_RANK: Record<Certainty, number> = { resolved: 0, heuristic: 1, unresolved: 2 };

export interface EdgeIn {
  from: string;
  to: string;
  certainty?: Certainty;
  typeOnly?: boolean;
}

export interface ViewEdge {
  from: string;
  to: string;
  /** Number of file-level imports folded into this edge. */
  weight: number;
  /** Worst certainty among the folded imports; absent on old analyses means resolved. */
  certainty: Certainty;
  /** At least one folded import is part of an import cycle. */
  cycle: boolean;
  /** Every folded import is type-only. */
  typeOnly: boolean;
}

/** Fold file-level edges onto view items. Edges inside one cluster disappear; the rest are merged per pair. */
export function aggregateEdges(
  edges: readonly EdgeIn[],
  ownerOf: ReadonlyMap<string, string>,
  isCycle: (e: EdgeIn) => boolean = () => false,
  maxEdges = 3000,
): { edges: ViewEdge[]; dropped: number } {
  const by = new Map<string, ViewEdge>();
  for (const e of edges) {
    const a = ownerOf.get(e.from),
      b = ownerOf.get(e.to);
    if (a == null || b == null || a === b) continue;
    const k = a + '\u0000' + b;
    const cert = e.certainty ?? 'resolved';
    const cyc = isCycle(e);
    const prev = by.get(k);
    if (!prev) by.set(k, { from: a, to: b, weight: 1, certainty: cert, cycle: cyc, typeOnly: !!e.typeOnly });
    else {
      prev.weight++;
      if (CERT_RANK[cert] > CERT_RANK[prev.certainty]) prev.certainty = cert;
      prev.cycle ||= cyc;
      prev.typeOnly &&= !!e.typeOnly;
    }
  }
  let out = [...by.values()];
  let dropped = 0;
  if (out.length > maxEdges) {
    // keep cycle edges and the heaviest links
    out.sort((x, y) => Number(y.cycle) - Number(x.cycle) || y.weight - x.weight || (x.from + x.to < y.from + y.to ? -1 : 1));
    dropped = out.length - maxEdges;
    out = out.slice(0, maxEdges);
  }
  out.sort((x, y) => (x.from === y.from ? (x.to < y.to ? -1 : 1) : x.from < y.from ? -1 : 1));
  return { edges: out, dropped };
}
