/**
 * Ranking step: turn reached dependents into risk-tiered affected entries and
 * graph test candidates. Pure: no I/O and no language-specific behaviour.
 */

import { isProven } from "./graph.js";
import type { GraphStore } from "./graph.js";
import type { EdgeKind, GraphEdge, GraphNode } from "./model.js";
import type {
  AffectedEntry,
  ChangeType,
  ChangedSymbol,
  Confidence,
  TestCandidate,
} from "./model.js";
import type { Reached } from "./traverse.js";

export interface RankInput {
  store: GraphStore;
  changed: ChangedSymbol[];
  reached: Reached[];
  isTestNode(node: GraphNode): boolean;
}

/** The same reference kinds the traversal walks. */
const REFERENCE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>([
  "calls",
  "renders",
  "extends",
  "implements",
  "imports",
  "references",
]);

const RISK_RANK = { high: 0, med: 1, low: 2 } as const;
const CHANGE_RANK: Record<ChangeType, number> = {
  deleted: 3,
  removed: 3,
  signature: 2,
  body: 1,
  added: 0,
};

interface EntryHit {
  label: string;
  file: string;
  line: number;
  distance: number;
}

function isEntry(node: GraphNode | undefined): node is GraphNode {
  return node !== undefined && (node.entry !== undefined || node.kind === "route");
}

function nameOf(node: GraphNode | undefined, id: string): string {
  if (!node) return id.split("#").pop() || id;
  if (node.name) return node.name;
  if (node.entry?.label) return node.entry.label;
  return node.id.split("#").pop() || node.id;
}

function fileOf(node: GraphNode | undefined, id: string): string {
  return node?.file || id.split("#")[0] || "";
}

/** Nearest entry labels, reached over proven dependents (incoming edges). */
function nearestEntries(store: GraphStore, start: string, maxHops: number): EntryHit[] {
  const hits: EntryHit[] = [];
  const seen = new Set<string>([start]);
  let frontier = [start];

  for (let distance = 0; distance <= maxHops && frontier.length > 0; distance++) {
    const next: string[] = [];
    for (const id of frontier) {
      const node = store.node(id);
      if (isEntry(node)) {
        hits.push({
          label: node.entry?.label ?? nameOf(node, id),
          file: node.entry?.file ?? node.file,
          line: node.entry?.line ?? node.line,
          distance,
        });
      }
      if (distance === maxHops) continue;
      for (const edge of store.incoming(id)) {
        if (!isProven(edge.confidence) || !REFERENCE_KINDS.has(edge.kind)) continue;
        if (seen.has(edge.from)) continue;
        seen.add(edge.from);
        next.push(edge.from);
      }
    }
    frontier = next;
  }

  if (hits.length === 0) return [];
  const nearest = Math.min(...hits.map((hit) => hit.distance));
  return hits
    .filter((hit) => hit.distance === nearest)
    .sort((a, b) =>
      (a.label < b.label ? -1 : a.label > b.label ? 1 : 0) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line,
    );
}

function whyFor(edge: GraphEdge | undefined, parent: GraphNode | undefined): string {
  if (!edge) return "unknown reference";
  if (!isProven(edge.confidence)) return "name match only (guess)";
  return `${edge.kind} ${nameOf(parent, edge.to)}`;
}

function reasonFor(edge: GraphEdge | undefined, parent: GraphNode | undefined): string {
  const edgeKind = edge?.kind ?? "references";
  const name = nameOf(parent, edge?.to ?? "");
  if (parent && /(^|\/)conftest\.py$/.test(parent.file)) return `fixture ${name} (conftest)`;
  return `${edgeKind} ${name}`;
}

function fanIn(store: GraphStore, id: string): number {
  const files = new Set<string>();
  for (const edge of store.incoming(id)) {
    if (!REFERENCE_KINDS.has(edge.kind)) continue;
    files.add(edge.file || fileOf(undefined, edge.from));
  }
  return files.size;
}

function isPackage(node: GraphNode): boolean {
  return node.kind === "package" || node.granularity === "package";
}

/** Directory of a posix file path; the empty string for a root-level file. */
function directoryOf(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash < 0 ? "" : file.slice(0, slash);
}

interface Ranked {
  entry: AffectedEntry;
  dependents: number;
  changeRank: number;
}

export function rankAffected(input: RankInput): {
  affected: AffectedEntry[];
  graphTests: TestCandidate[];
} {
  const { store, reached, changed } = input;
  const byId = new Map(changed.map((item) => [item.id, item.changeType]));
  const byFileSymbol = new Map(changed.map((item) => [`${item.file}#${item.symbol}`, item.changeType]));
  const candidates: TestCandidate[] = [];
  const ranked: Ranked[] = [];
  const packages = new Map<string, GraphNode>();

  for (const item of reached) {
    const node = store.node(item.id);
    if (node !== undefined && isPackage(node)) {
      packages.set(node.id, node);
      continue;
    }
    if (node !== undefined && input.isTestNode(node)) {
      const parent = store.node(item.parent);
      candidates.push({
        file: fileOf(node, item.id),
        language: node.language,
        confidence: item.confidence,
        reason: reasonFor(item.edge, parent),
        nodeId: item.id,
      });
      continue;
    }

    const through = isProven(item.confidence);
    const entries = through ? nearestEntries(store, item.id, 2) : [];
    const risk: AffectedEntry["risk"] = !through
      ? "low"
      : entries.length > 0
        ? "high"
        : "med";
    const first = entries[0];
    const changeType =
      byId.get(item.id) ??
      byFileSymbol.get(`${fileOf(node, item.id)}#${nameOf(node, item.id)}`) ??
      "added";

    ranked.push({
      entry: {
        id: item.id,
        parent: item.parent,
        symbol: nameOf(node, item.id),
        file: fileOf(node, item.id),
        line: node?.line ?? 0,
        kind: node?.kind ?? "function",
        language: node?.language ?? "",
        granularity: node?.granularity ?? "symbol",
        distance: item.distance,
        risk,
        confidence: item.confidence,
        why: whyFor(item.edge, store.node(item.parent)),
        via: entries.map((hit) => hit.label),
        ...(first ? { viaAt: { file: first.file, line: first.line } } : {}),
      },
      dependents: fanIn(store, item.id),
      changeRank: CHANGE_RANK[changeType],
    });
  }

  // A package is listed when a symbol inside it is affected. Its distance is
  // the smallest affected-symbol distance; its risk is the highest one.
  const packagesByDirectory = new Map<string, GraphNode>();
  for (const node of packages.values()) packagesByDirectory.set(node.file, node);
  const changedSymbol = changed[0];
  const changedDirectory = directoryOf(changedSymbol?.file ?? "");
  const grouped = new Map<string, { node: GraphNode; symbols: Ranked[] }>();
  for (const symbol of ranked) {
    const dir = directoryOf(symbol.entry.file);
    let packageNode = packagesByDirectory.get(dir);
    if (!packageNode) {
      const candidate = store.node(`pkg:${dir}`);
      if (candidate !== undefined && isPackage(candidate)) {
        packageNode = candidate;
        packagesByDirectory.set(dir, candidate);
      }
    }
    if (packageNode === undefined) continue;
    const isChangedSymbol =
      symbol.entry.id === changedSymbol?.id ||
      (symbol.entry.file === changedSymbol?.file && symbol.entry.symbol === changedSymbol?.symbol);
    if (dir === changedDirectory && isChangedSymbol) continue;
    let group = grouped.get(packageNode.id);
    if (!group) grouped.set(packageNode.id, (group = { node: packageNode, symbols: [] }));
    group.symbols.push(symbol);
  }

  for (const group of grouped.values()) {
    const symbols = [...group.symbols].sort(compareNearest);
    const nearest = symbols[0];
    if (!nearest) continue;
    let risk = nearest.entry.risk;
    for (const symbol of symbols) {
      if (RISK_RANK[symbol.entry.risk] < RISK_RANK[risk]) risk = symbol.entry.risk;
    }
    ranked.push({
      entry: {
        id: group.node.id,
        parent: nearest.entry.parent,
        symbol: nameOf(group.node, group.node.id),
        file: group.node.file,
        line: group.node.line,
        kind: group.node.kind,
        language: group.node.language,
        granularity: group.node.granularity,
        distance: Math.min(...symbols.map((symbol) => symbol.entry.distance)),
        risk,
        confidence: nearest.entry.confidence,
        why: `package of the affected symbol ${nearest.entry.symbol}`,
        via: [...nearest.entry.via],
        ...(nearest.entry.viaAt ? { viaAt: { ...nearest.entry.viaAt } } : {}),
      },
      dependents: fanIn(store, group.node.id),
      changeRank: nearest.changeRank,
    });
  }

  ranked.sort((a, b) => {
    const x = a.entry;
    const y = b.entry;
    return (
      RISK_RANK[x.risk] - RISK_RANK[y.risk] ||
      x.distance - y.distance ||
      b.dependents - a.dependents ||
      b.changeRank - a.changeRank ||
      (x.file < y.file ? -1 : x.file > y.file ? 1 : 0) ||
      x.line - y.line ||
      (x.symbol < y.symbol ? -1 : x.symbol > y.symbol ? 1 : 0) ||
      (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
    );
  });

  const tests = new Map<string, TestCandidate>();
  for (const candidate of candidates) {
    const previous = tests.get(candidate.file);
    if (!previous || confidenceOrder(candidate.confidence) > confidenceOrder(previous.confidence)) {
      tests.set(candidate.file, candidate);
    }
  }

  return {
    affected: ranked.map((item) => item.entry),
    graphTests: [...tests.values()].sort((a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0),
    ),
  };
}

function compareNearest(a: Ranked, b: Ranked): number {
  return (
    a.entry.distance - b.entry.distance ||
    RISK_RANK[a.entry.risk] - RISK_RANK[b.entry.risk] ||
    (a.entry.file < b.entry.file ? -1 : a.entry.file > b.entry.file ? 1 : 0) ||
    a.entry.line - b.entry.line ||
    (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0)
  );
}

function confidenceOrder(confidence: Confidence): number {
  return confidence === "resolved" ? 3 : confidence === "inferred" ? 2 : confidence === "name-match" ? 1 : 0;
}
