import type { AnalysisBudget } from "./budget.js";
import type { Cache } from "./cache.js";
import type { FileStamps } from "./file-stamps.js";
import type { ChangedSymbol, Graph, Language, NodeId } from "./model.js";

/** A file the core discovered (git ls-files -co --exclude-standard) and an adapter claimed. */
export interface FileRef {
  /** posix, relative to root */
  path: string;
  /** absolute, native separators */
  abs: string;
  /** content hash (sha1 hex) */
  hash: string;
}

export interface AdapterContext {
  root: string;
  /** .blastradius/ under root */
  cacheDir: string;
  /** true only in `br test` or with --runner-assist (runner gate rule) */
  runnerGateOpen: boolean;
  /** Shared by the analysis stages for this run. */
  cache?: Cache;
  fileStamps?: FileStamps;
  analysisBudget?: AnalysisBudget;
  allSymbols?: boolean;
  /** Source overrides when reconstructing dependencies at the comparison revision. */
  historicalSources?: Readonly<Record<string, string>>;
  historicalExcluded?: ReadonlySet<string>;
  warn(message: string): void;
}

export interface Capabilities {
  fidelity: "high" | "medium" | "low";
  toolchain: string | null;
  available: boolean;
  degradedReason: string | null;
}

export interface FileDiff {
  file: string;
  oldFile?: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  hunks: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number }>;
  /** Old content (from `git show <ref>:<path>`) for deleted/modified files, when available. */
  oldText?: string;
}

export interface RunnerPlan {
  runner: string;
  /** argv[0] is resolved by the core; never a shell string. */
  argv: string[];
  /** Copy-paste display form. */
  display: string;
  testFiles: string[];
  note?: string;
}

export interface TestSelector {
  isTestFile(path: string): boolean;
  plan(testFiles: string[], ctx: AdapterContext): Promise<RunnerPlan[]>;
}

/**
 * Two-tier analysis (decided 2026-11-30). Discovery is done once by the core; adapters
 * claim files with `claims()` instead of each implementing discover().
 */
export interface Adapter {
  id: Language;
  claims(path: string): boolean;
  capabilities(ctx: AdapterContext): Promise<Capabilities>;
  /** Cheap, whole repo, cacheable per file hash: file/module/package nodes + imports edges. */
  moduleGraph(files: FileRef[], ctx: AdapterContext): Promise<Graph>;
  changedSymbols(diffs: FileDiff[], ctx: AdapterContext): Promise<ChangedSymbol[]>;
  /** Symbol level, only on candidate files: who uses `targets`? Called once per BFS hop. */
  resolveUses(targets: NodeId[], candidates: FileRef[], ctx: AdapterContext): Promise<Graph>;
  testSelector(ctx: AdapterContext): Promise<TestSelector>;
}
