// Dependency graph construction, metrics and cycle detection.
import type { CodeAnalysisResult, DependencyEdge, FileFacts, GraphMetrics, ParserKind } from '../../contracts/analysis';
import type { Resolver } from './resolve';

/**
 * Builds one DependencyEdge per resolved target of every literal import. Imports with a non-literal specifier
 * (`import(variable)`, `require(expr)`) are recorded in the facts but never produce an edge.
 */
export function buildEdges(files: readonly FileFacts[], resolver: Resolver): DependencyEdge[] {
  const edges: DependencyEdge[] = [];
  for (const f of files) {
    if (f.skipped || f.language === 'unsupported') continue;
    for (const imp of f.imports) {
      if (!imp.literal) continue;
      const targets = resolver.resolve(f.path, { specifier: imp.specifier, names: imp.names, kind: imp.kind, language: f.language });
      for (const t of targets) {
        edges.push({
          from: f.path,
          to: t.to,
          specifier: imp.specifier,
          kind: imp.kind,
          certainty: t.certainty,
          external: t.external,
          typeOnly: imp.typeOnly,
          line: imp.line,
        });
      }
    }
  }
  return edges;
}

/**
 * Strongly connected components via an ITERATIVE Tarjan (explicit stack: survives chains of any length).
 * Returns every SCC with more than one node plus every node with a self loop, each sorted, the list sorted by first member.
 */
export function findStronglyConnectedCycles(nodes: readonly string[], pairs: Iterable<readonly [string, string]>): string[][] {
  const order = [...new Set(nodes)].sort();
  const index = new Map<string, number>();
  order.forEach((p, i) => index.set(p, i));
  const n = order.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const selfLoop = new Array<boolean>(n).fill(false);
  const seen = new Set<number>();
  for (const [a, b] of pairs) {
    const i = index.get(a);
    const j = index.get(b);
    if (i === undefined || j === undefined) continue;
    if (i === j) {
      selfLoop[i] = true;
      continue;
    }
    const key = i * n + j;
    if (seen.has(key)) continue;
    seen.add(key);
    adj[i].push(j);
  }
  for (const list of adj) list.sort((x, y) => x - y);

  const idx = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const callV: number[] = [];
  const callE: number[] = [];
  const sccs: string[][] = [];
  let counter = 0;

  for (let root = 0; root < n; root++) {
    if (idx[root] !== -1) continue;
    callV.push(root);
    callE.push(0);
    idx[root] = low[root] = counter++;
    stack.push(root);
    onStack[root] = 1;
    while (callV.length > 0) {
      const v = callV[callV.length - 1];
      const ei = callE[callE.length - 1];
      if (ei < adj[v].length) {
        callE[callE.length - 1] = ei + 1;
        const w = adj[v][ei];
        if (idx[w] === -1) {
          idx[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = 1;
          callV.push(w);
          callE.push(0);
        } else if (onStack[w]) low[v] = Math.min(low[v], idx[w]);
      } else {
        if (low[v] === idx[v]) {
          const comp: number[] = [];
          let w: number;
          do {
            w = stack.pop() as number;
            onStack[w] = 0;
            comp.push(w);
          } while (w !== v);
          if (comp.length > 1 || selfLoop[comp[0]]) sccs.push(comp.map(i => order[i]).sort());
        }
        callV.pop();
        callE.pop();
        if (callV.length > 0) {
          const parent = callV[callV.length - 1];
          low[parent] = Math.min(low[parent], low[v]);
        }
      }
    }
  }
  return sccs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a.length - b.length));
}

/**
 * Cycles over RUNTIME edges: type-only imports are erased at compile time, so a type-only loop is not a runtime cycle.
 * Heuristic edges are included (they are plausible edges); unresolved/external edges have no target and are excluded.
 */
export function findCycles(files: readonly FileFacts[], edges: readonly DependencyEdge[]): string[][] {
  const pairs: [string, string][] = [];
  for (const e of edges) if (e.to !== null && !e.typeOnly) pairs.push([e.from, e.to]);
  return findStronglyConnectedCycles(
    files.map(f => f.path),
    pairs,
  );
}

function pickMax(counts: Map<string, number>): { path: string; count: number } | null {
  let best: { path: string; count: number } | null = null;
  for (const [path, count] of counts) if (!best || count > best.count || (count === best.count && path < best.path)) best = { path, count };
  return best;
}

export function computeMetrics(files: readonly FileFacts[], edges: readonly DependencyEdge[], cycles: string[][]): GraphMetrics {
  const pairs = new Set<string>();
  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  const externals = new Set<string>();
  let unresolved = 0;
  let heuristic = 0;
  for (const e of edges) {
    if (e.certainty === 'unresolved') unresolved++;
    if (e.certainty === 'heuristic') heuristic++;
    if (e.external !== null) externals.add(e.external);
    if (e.to === null || e.to === e.from) continue;
    const key = `${e.from}\u0000${e.to}`;
    if (pairs.has(key)) continue;
    pairs.add(key);
    fanOut.set(e.from, (fanOut.get(e.from) ?? 0) + 1);
    fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + 1);
  }
  const parserCounts: Record<ParserKind, number> = { 'typescript-ast': 0, 'tree-sitter': 0, heuristic: 0, none: 0 };
  let skipped = 0;
  for (const f of files) {
    parserCounts[f.parser]++;
    if (f.skipped) skipped++;
  }
  return {
    fileCount: files.length,
    parsedFileCount: files.length - skipped,
    skippedFileCount: skipped,
    internalEdgeCount: pairs.size,
    externalPackageCount: externals.size,
    unresolvedImportCount: unresolved,
    heuristicEdgeCount: heuristic,
    cycles,
    maxFanIn: pickMax(fanIn),
    maxFanOut: pickMax(fanOut),
    parserCounts,
  };
}

export function externalUsage(edges: readonly DependencyEdge[]): { name: string; usedBy: number }[] {
  const by = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.external === null) continue;
    let s = by.get(e.external);
    if (!s) by.set(e.external, (s = new Set()));
    s.add(e.from);
  }
  return [...by].map(([name, set]) => ({ name, usedBy: set.size })).sort((a, b) => b.usedBy - a.usedBy || (a.name < b.name ? -1 : 1));
}

export function buildGraphResult(files: FileFacts[], resolver: Resolver): CodeAnalysisResult {
  const edges = buildEdges(files, resolver);
  const cycles = findCycles(files, edges);
  return {
    files,
    edges,
    externalPackages: externalUsage(edges),
    workspaces: resolver.workspaces,
    metrics: computeMetrics(files, edges, cycles),
  };
}
