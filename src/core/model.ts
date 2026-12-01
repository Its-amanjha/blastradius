/**
 * Shared data model. Language-neutral: `language` is an opaque adapter id string and the
 * core never branches on it. See docs/CONTRACTS.md for conventions.
 *
 * Paths: always posix, relative to the analysed root ("src/lib/cart.ts"). Lines: 1-based.
 */

export type Language = string;

export type Confidence = "resolved" | "inferred" | "name-match" | "unknown";
export type Risk = "high" | "med" | "low";

export type NodeKind =
  | "file" | "module" | "package" | "function" | "class" | "struct" | "method"
  | "component" | "hook" | "route" | "task" | "test" | "interface" | "type"
  /** package-level var/const whose initializer references other symbols */
  | "variable";

export type EdgeKind =
  | "imports" | "calls" | "renders" | "extends" | "implements" | "tests" | "decorates"
  /** a non-call use: function passed as a value, type reference, constant read */
  | "references";

export type Granularity = "symbol" | "file" | "package";

/**
 * Node ids:
 *   file/module node      "src/lib/cart.ts"
 *   symbol                "src/lib/cart.ts#calculateTotal", "shop/cart.py#Cart.total"
 *   Go package            "pkg:internal/cart"            (module-relative dir)
 *   Go symbol             "internal/cart/cart.go#Total", "internal/cart/cart.go#Cart.Total"
 *   route (synthetic)     "route:POST /api/checkout"
 */
export type NodeId = string;

export type EntryKind = "route" | "page" | "main" | "task" | "cli" | "worker" | "handler" | "public-api";

export interface EntryInfo {
  kind: EntryKind;
  /** Human label, e.g. "POST /api/checkout", "HTTP handler", "celery task". */
  label: string;
  /** Where the registration lives (may differ from the node's own file). */
  file: string;
  line: number;
}

export interface GraphNode {
  id: NodeId;
  kind: NodeKind;
  name: string;
  language: Language;
  file: string;
  line: number;
  endLine?: number;
  exported?: boolean;
  isTest?: boolean;
  granularity: Granularity;
  entry?: EntryInfo;
}

/** `from` depends on `to` (from calls/imports/renders… to). Reverse traversal walks to → from. */
export interface GraphEdge {
  from: NodeId;
  to: NodeId;
  kind: EdgeKind;
  confidence: Confidence;
  /** Where the reference is written. */
  file: string;
  line: number;
}

export interface Unverified {
  file: string;
  line?: number;
  reason: string;
  language: Language;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  unverified: Unverified[];
}

export type ChangeType = "signature" | "body" | "added" | "deleted" | "removed";

export interface ChangedSymbol {
  id: NodeId;
  file: string;
  line: number;
  symbol: string;
  kind: NodeKind;
  language: Language;
  exported: boolean;
  changeType: ChangeType;
  hunks: Array<[number, number]>;
}

// ---------------------------------------------------------------------------
// Report = the JSON output contract. Renderers consume only this.
// ---------------------------------------------------------------------------

export type Validated = "list" | "collected" | "paths" | "none";
export type TestsTotalSource = "list" | "collected" | "glob";

export interface AffectedEntry {
  id: NodeId;
  /** Id of the node one hop closer to the change (a changed symbol id at distance 1). */
  parent: NodeId;
  symbol: string;
  file: string;
  line: number;
  kind: NodeKind;
  language: Language;
  granularity: Granularity;
  distance: number;
  risk: Risk;
  /** Weakest confidence on the path from the change to this node. */
  confidence: Confidence;
  why: string;
  /** Entry-point labels that make this node risky, e.g. ["POST /api/checkout"]. */
  via: string[];
  /** Location of the first `via` entry, for "reached by … route.ts:9". */
  viaAt?: { file: string; line: number };
}

export interface TestEntry {
  file: string;
  reason: string;
  confidence: Confidence;
  language: Language;
  command: string;
  validated: Validated;
  /** Required when validated === "none" after an attempted check; omitted otherwise. */
  validatedReason?: string;
  /** Printed note, e.g. "requires a running app". */
  note?: string;
  sources: Array<"graph" | "runner" | "convention" | "setup" | "coverage">;
}

export interface Report {
  tool: "blastradius";
  version: string;
  source: {
    root: string;
    sha: string | null;
    dirty: boolean;
    /** The ref diffed against, e.g. "HEAD" or "HEAD~1". */
    ref: string;
    languages: Language[];
  };
  changedFiles: string[];
  changed: ChangedSymbol[];
  affected: AffectedEntry[];
  tests: TestEntry[];
  unverified: Unverified[];
  warnings: string[];
  stats: {
    files: number;
    symbols: number;
    links: number;
    ms: number;
    testsTotal: number;
    testsTotalSource: TestsTotalSource;
  };
}

/**
 * A test file reached through the graph (a dependent that is itself a test). Produced by the
 * risk/ranking step, consumed by test selection, which merges it with runner and convention
 * sources into `TestEntry`.
 */
export interface TestCandidate {
  file: string;
  language: Language;
  confidence: Confidence;
  /** e.g. "imports cart.ts", "fixture cart_service (conftest)" */
  reason: string;
  nodeId: NodeId;
}
