// Import-cycle detection for the map, computed in the browser from the analysis graph.
// The server marks files with GraphNode.inCycle; edges carry no cycle flag, so an edge is "in a cycle" when both
// ends belong to the same strongly connected component. Type-only imports are erased at compile time and are not
// runtime cycles, which matches the server's rule.

export interface CycleEdgeInput {
  from: string;
  to: string;
  typeOnly?: boolean;
}

export interface CycleInfo {
  /** Files that are part of an import cycle (client-side computation). */
  nodes: Set<string>;
  /** Component index per file; only files in a cycle are present. */
  component: Map<string, number>;
  /** Number of distinct cycles (non-trivial components, or self imports). */
  count: number;
}

/** Iterative Tarjan SCC. Safe for very deep graphs (no recursion). */
export function findCycles(ids: readonly string[], edges: readonly CycleEdgeInput[]): CycleInfo {
  const index = new Map<string, number>();
  ids.forEach((id, i) => index.set(id, i));
  const n = ids.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const selfLoop = new Uint8Array(n);
  for (const e of edges) {
    if (e.typeOnly) continue;
    const a = index.get(e.from),
      b = index.get(e.to);
    if (a == null || b == null) continue;
    if (a === b) selfLoop[a] = 1;
    else adj[a].push(b);
  }
  const idx = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const comp = new Int32Array(n).fill(-1);
  let counter = 0,
    compCount = 0;
  const work: [number, number][] = [];
  for (let s = 0; s < n; s++) {
    if (idx[s] !== -1) continue;
    work.push([s, 0]);
    while (work.length) {
      const top = work[work.length - 1];
      const v = top[0];
      if (top[1] === 0 && idx[v] === -1) {
        idx[v] = low[v] = counter++;
        stack.push(v);
        onStack[v] = 1;
      }
      if (top[1] < adj[v].length) {
        const w = adj[v][top[1]++];
        if (idx[w] === -1) work.push([w, 0]);
        else if (onStack[w]) low[v] = Math.min(low[v], idx[w]);
        continue;
      }
      work.pop();
      if (work.length) {
        const p = work[work.length - 1][0];
        low[p] = Math.min(low[p], low[v]);
      }
      if (low[v] === idx[v]) {
        let w: number;
        do {
          w = stack.pop()!;
          onStack[w] = 0;
          comp[w] = compCount;
        } while (w !== v);
        compCount++;
      }
    }
  }
  const size = new Int32Array(compCount);
  for (let i = 0; i < n; i++) size[comp[i]]++;
  const nodes = new Set<string>();
  const component = new Map<string, number>();
  const cyclic = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (size[comp[i]] > 1 || selfLoop[i]) {
      nodes.add(ids[i]);
      component.set(ids[i], comp[i]);
      cyclic.add(comp[i]);
    }
  }
  return { nodes, component, count: cyclic.size };
}

/**
 * Files to treat as "in a cycle". The server's flag wins when the analysis has it (v2 analyses);
 * older analyses have no flag, so the client-side result is used for them.
 */
export function cycleNodeSet(nodes: readonly { id: string; inCycle?: boolean }[], computed: CycleInfo): Set<string> {
  const hasServerFlag = nodes.some(n => n.inCycle !== undefined);
  if (!hasServerFlag) return new Set(computed.nodes);
  return new Set(nodes.filter(n => n.inCycle).map(n => n.id));
}

/** True when this edge is part of a cycle: a runtime import whose two ends are in the same component. */
export function isCycleEdge(e: CycleEdgeInput, info: CycleInfo): boolean {
  if (e.typeOnly) return false;
  const a = info.component.get(e.from);
  return a != null && a === info.component.get(e.to);
}
