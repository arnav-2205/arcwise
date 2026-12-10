// Builds what the map draws from the full analysis graph: filters, cycle marks, directory clusters and folded edges.
import type { GEdge, GNode } from '../graphTypes';
import { aggregateEdges, clusterFiles, DEFAULT_MAX_NODES, type EdgeIn } from './cluster';
import { cycleNodeSet, findCycles, isCycleEdge, type CycleInfo } from './cycles';
import { applyFilters, type FileFacts, type GraphFilters } from './query';

export interface SourceNode extends FileFacts {
  inCycle?: boolean;
}

export interface MapCounts {
  /** Every file in the analysis graph. */
  totalFiles: number;
  /** Files left after filters. */
  filteredFiles: number;
  /** Items drawn (files plus clusters). */
  shownNodes: number;
  /** Files drawn as their own node. */
  shownFiles: number;
  /** Files folded into clusters. */
  clusteredFiles: number;
  clusters: number;
  shownEdges: number;
  droppedEdges: number;
}

export interface MapView {
  nodes: GNode[];
  edges: GEdge[];
  /** View item id for every visible file. */
  ownerOf: Map<string, string>;
  counts: MapCounts;
  cycles: { files: Set<string>; count: number };
  refused: string[];
  clustered: boolean;
}

/** Style of a cluster from its members: the most common non-dim colour, dim only when every member is dim. */
export function clusterStyle(members: readonly GNode[]): Pick<GNode, 'color' | 'dim' | 'ring' | 'layer'> {
  const live = members.filter(m => !m.dim);
  const pool = live.length ? live : members;
  const tally = new Map<string, number>();
  for (const m of pool) tally.set(m.color, (tally.get(m.color) ?? 0) + 1);
  const color = [...tally.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? '#C9CDBF';
  const layers = new Map<string, number>();
  for (const m of pool) layers.set(m.layer, (layers.get(m.layer) ?? 0) + 1);
  const layer = [...layers.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? 'service';
  const ring = live.find(m => m.ring)?.ring ?? null;
  return { color, dim: live.length === 0, ring, layer };
}

const lastSegment = (p: string) => {
  const clean = p.endsWith('/*') ? p.slice(0, -2) : p === '*' ? '' : p;
  const seg = clean.split('/').pop() || '(root)';
  return p === '*' || p.endsWith('/*') ? `${seg} files` : `${seg}/`;
};

export function buildMapView(
  files: readonly SourceNode[],
  edges: readonly (EdgeIn & { typeOnly?: boolean })[],
  styleOf: ReadonlyMap<string, GNode>,
  opts: { filters: GraphFilters; expand?: Iterable<string>; maxNodes?: number; cycleInfo?: CycleInfo },
): MapView {
  const info =
    opts.cycleInfo ??
    findCycles(
      files.map(f => f.id),
      edges,
    );
  const cycleFiles = cycleNodeSet(files, info);
  const kept = applyFilters(files, opts.filters, cycleFiles);
  const cl = clusterFiles(
    kept.map(f => f.id),
    { maxNodes: opts.maxNodes ?? DEFAULT_MAX_NODES, expand: opts.expand },
  );
  const nodes: GNode[] = cl.items.map(it => {
    if (it.kind === 'file') {
      const s = styleOf.get(it.id);
      const base: GNode = s ?? { id: it.id, label: it.id.split('/').pop() ?? it.id, layer: 'service', color: '#C9CDBF', size: 0.2 };
      return { ...base, kind: 'file', cycle: cycleFiles.has(it.id) };
    }
    const members = it.members.map(m => styleOf.get(m)).filter((m): m is GNode => !!m);
    const st = clusterStyle(members);
    return {
      id: it.id,
      label: lastSegment(it.path),
      sub: it.path,
      kind: 'cluster',
      count: it.members.length,
      size: 0.24 + Math.min(0.3, Math.log10(1 + it.members.length) * 0.1),
      cycle: it.members.some(m => cycleFiles.has(m)),
      ...st,
    };
  });
  // An edge between two clusters is only a "cycle" edge when a member-level cycle edge was folded into it.
  const agg = aggregateEdges(edges, cl.ownerOf, e => cycleFiles.has(e.from) && cycleFiles.has(e.to) && isCycleEdge(e, info));
  const clusters = cl.items.filter(i => i.kind === 'cluster');
  const clusteredFiles = clusters.reduce((s, c) => s + c.members.length, 0);
  return {
    nodes,
    edges: agg.edges.map(e => ({ from: e.from, to: e.to, certainty: e.certainty, cycle: e.cycle, weight: e.weight })),
    ownerOf: cl.ownerOf,
    counts: {
      totalFiles: files.length,
      filteredFiles: kept.length,
      shownNodes: nodes.length,
      shownFiles: nodes.length - clusters.length,
      clusteredFiles,
      clusters: clusters.length,
      shownEdges: agg.edges.length,
      droppedEdges: agg.dropped,
    },
    cycles: { files: cycleFiles, count: info.count },
    refused: cl.refused,
    clustered: cl.clustered,
  };
}

/** The banner text. Never silent: whenever not every file is drawn on its own, it says so. */
export function bannerText(c: MapCounts, filtered: boolean): string | null {
  const parts: string[] = [];
  if (c.clusteredFiles > 0)
    parts.push(
      `Showing ${c.shownFiles.toLocaleString('en-US')} of ${c.filteredFiles.toLocaleString('en-US')} files individually; ${c.clusteredFiles.toLocaleString('en-US')} grouped into ${c.clusters} folder${c.clusters === 1 ? '' : 's'} (clustered)`,
    );
  if (filtered) parts.push(`${c.filteredFiles.toLocaleString('en-US')} of ${c.totalFiles.toLocaleString('en-US')} files match the filters`);
  if (c.droppedEdges > 0) parts.push(`${c.droppedEdges.toLocaleString('en-US')} weakest links hidden`);
  return parts.length ? parts.join('. ') + '.' : null;
}
