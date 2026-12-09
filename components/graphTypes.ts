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
}
export interface GEdge {
  from: string;
  to: string;
}
export interface GLayer {
  key: string;
  name: string;
  color: string;
}
