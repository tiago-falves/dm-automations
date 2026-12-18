// The automation as data: a graph of typed blocks. Stored as JSON in an immutable version.

export type NodeId = string;

/** Where an outcome leads: another step, or the end of the run with a named result. */
export type Edge = NodeId | { end: string };

export interface GraphNode {
  label?: string; // the owner's name for the step, for display only
  type: string; // "send_dm@1"
  config: unknown; // checked against the block's schema at publish
  next: Record<string, Edge>; // one edge per outcome of the block
  maxVisits?: number; // required on every node inside a loop
}

export interface Graph {
  start: NodeId;
  nodes: Record<NodeId, GraphNode>;
}

export function nodeOf(graph: Graph, id: NodeId): GraphNode {
  const node = graph.nodes[id];
  if (!node) throw new Error(`graph has no node "${id}"`);
  return node;
}

export function isEnd(edge: Edge): edge is { end: string } {
  return typeof edge === 'object';
}
