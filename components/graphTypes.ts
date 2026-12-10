/** Shapes shared by the graph renderer and the code that feeds it. */
export interface GNode {
  id: string;
  label: string;
  sub?: string;
  layer: string;
  color: string;
  size: number;
  dim?: boolean;
  ring?: string | null;
  /** 'cluster' = a directory group standing for `count` files; drawn as a rounded square. Default 'file'. */
  kind?: 'file' | 'cluster';
  count?: number;
  /** Part of an import cycle (a cluster: contains a file that is). */
  cycle?: boolean;
}
export interface GEdge {
  from: string;
  to: string;
  /** heuristic/unresolved edges are drawn dashed. Absent = resolved. */
  certainty?: 'resolved' | 'heuristic' | 'unresolved';
  /** Part of an import cycle: drawn in the cycle colour. */
  cycle?: boolean;
  /** Number of file-level imports folded into this edge. */
  weight?: number;
}
export interface GLayer {
  key: string;
  name: string;
  color: string;
}
