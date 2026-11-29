import type { Confidence, Graph, GraphEdge, GraphNode, NodeId, Unverified } from "./model.js";
import { compareStrings } from "./paths.js";

const RANK: Record<Confidence, number> = { resolved: 3, inferred: 2, "name-match": 1, unknown: 0 };

export function confidenceRank(c: Confidence): number {
  return RANK[c];
}

/** The weaker of two confidences (a path is only as strong as its weakest hop). */
export function weaker(a: Confidence, b: Confidence): Confidence {
  return RANK[a] <= RANK[b] ? a : b;
}

/** Proven = resolved or inferred (PRD §5.3). */
export function isProven(c: Confidence): boolean {
  return RANK[c] >= RANK.inferred;
}

function edgeKey(e: GraphEdge): string {
  return `${e.from}\u0000${e.to}\u0000${e.kind}`;
}

function compareEdges(a: GraphEdge, b: GraphEdge): number {
  return compareStrings(a.from, b.from) || compareStrings(a.kind, b.kind) || compareStrings(a.to, b.to);
}

/** In-memory graph with a reverse index. Duplicate edges keep the strongest confidence. */
export class GraphStore {
  private readonly nodeMap = new Map<NodeId, GraphNode>();
  private readonly edgeMap = new Map<string, GraphEdge>();
  private readonly incomingMap = new Map<NodeId, Set<string>>();
  private readonly unverifiedMap = new Map<string, Unverified>();

  add(graph: Graph): void {
    for (const n of graph.nodes) this.addNode(n);
    for (const e of graph.edges) this.addEdge(e);
    for (const u of graph.unverified) this.addUnverified(u);
  }

  addNode(node: GraphNode): void {
    if (!this.nodeMap.has(node.id)) this.nodeMap.set(node.id, node);
  }

  addEdge(edge: GraphEdge): void {
    const key = edgeKey(edge);
    const prev = this.edgeMap.get(key);
    if (prev) {
      const better =
        RANK[edge.confidence] > RANK[prev.confidence] ||
        (RANK[edge.confidence] === RANK[prev.confidence] &&
          (compareStrings(edge.file, prev.file) || edge.line - prev.line) < 0);
      if (better) this.edgeMap.set(key, edge);
      return;
    }
    this.edgeMap.set(key, edge);
    let set = this.incomingMap.get(edge.to);
    if (!set) this.incomingMap.set(edge.to, (set = new Set()));
    set.add(key);
  }

  addUnverified(u: Unverified): void {
    this.unverifiedMap.set(`${u.file}\u0000${u.line ?? ""}\u0000${u.reason}`, u);
  }

  node(id: NodeId): GraphNode | undefined {
    return this.nodeMap.get(id);
  }

  /** Edges pointing at `id` (its dependents), deterministically sorted. */
  incoming(id: NodeId): GraphEdge[] {
    const keys = this.incomingMap.get(id);
    if (!keys) return [];
    return [...keys].map((k) => this.edgeMap.get(k)!).sort(compareEdges);
  }

  get nodeCount(): number {
    return this.nodeMap.size;
  }

  get edgeCount(): number {
    return this.edgeMap.size;
  }

  unverified(): Unverified[] {
    return [...this.unverifiedMap.values()].sort(
      (a, b) => compareStrings(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compareStrings(a.reason, b.reason),
    );
  }
}
