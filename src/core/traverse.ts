import type { GraphStore } from "./graph.js";
import { confidenceRank, weaker } from "./graph.js";
import type { Confidence, EdgeKind, GraphEdge, NodeId } from "./model.js";
import { compareStrings } from "./paths.js";

export interface Reached {
  id: NodeId;
  /** Node one hop closer to the change. */
  parent: NodeId;
  distance: number;
  /** Weakest confidence along the chosen path. */
  confidence: Confidence;
  /** The edge from this node to its parent. */
  edge: GraphEdge;
}

export interface TraverseOptions {
  maxDepth?: number;
  /** Stop after this many reached nodes; `truncated` reports it. */
  budget?: number;
  kinds?: readonly EdgeKind[];
}

const DEFAULT_KINDS: readonly EdgeKind[] = ["calls", "renders", "extends", "implements", "imports", "references"];

/**
 * Reverse BFS from the changed nodes over dependents. Cycle-safe; each node is reached once,
 * at its shortest distance. Among equally short paths, the strongest confidence wins, then the
 * lexicographically smallest parent, so the result is deterministic.
 */
export function reverseBfs(
  store: GraphStore,
  starts: readonly NodeId[],
  opts: TraverseOptions = {},
): { reached: Reached[]; truncated: boolean } {
  const maxDepth = opts.maxDepth ?? 3;
  const budget = opts.budget ?? 5000;
  const kinds = new Set(opts.kinds ?? DEFAULT_KINDS);

  const seen = new Set<NodeId>(starts);
  const pathConf = new Map<NodeId, Confidence>(starts.map((s) => [s, "resolved" as Confidence]));
  const reached: Reached[] = [];
  let frontier = [...new Set(starts)].sort(compareStrings);

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const best = new Map<NodeId, Reached>();
    for (const parent of frontier) {
      const parentConf = pathConf.get(parent) ?? "resolved";
      for (const edge of store.incoming(parent)) {
        if (!kinds.has(edge.kind) || seen.has(edge.from)) continue;
        const candidate: Reached = {
          id: edge.from,
          parent,
          distance: depth,
          confidence: weaker(parentConf, edge.confidence),
          edge,
        };
        const prev = best.get(edge.from);
        if (!prev || isBetter(candidate, prev)) best.set(edge.from, candidate);
      }
    }
    const level = [...best.values()].sort((a, b) => compareStrings(a.id, b.id));
    for (const r of level) {
      if (reached.length >= budget) return { reached, truncated: true };
      seen.add(r.id);
      pathConf.set(r.id, r.confidence);
      reached.push(r);
    }
    frontier = level.map((r) => r.id);
  }
  return { reached, truncated: false };
}

function isBetter(a: Reached, b: Reached): boolean {
  const byConf = confidenceRank(a.confidence) - confidenceRank(b.confidence);
  if (byConf !== 0) return byConf > 0;
  return compareStrings(a.parent, b.parent) < 0;
}
