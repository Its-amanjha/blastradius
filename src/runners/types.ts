import type { Confidence } from "../core/model.js";

/** A test runner this module knows how to detect and drive. */
export type RunnerId =
  | "vitest"
  | "jest"
  | "playwright"
  | "cypress"
  | "node-test"
  | "pytest"
  | "unittest"
  | "go-test";

export type PackageManager = "pnpm" | "yarn" | "npm";

export type TestSource = "graph" | "runner" | "convention" | "setup";

/** Where a single test file/package sits: which runner runs it, from which directory, as what. */
export interface Placement {
  runner: RunnerId;
  /** Absolute working directory the runner is invoked from. */
  cwd: string;
  pm: PackageManager | null;
  /**
   * The runner argument, relative to `cwd`: a test file path for most runners, a dotted module
   * for unittest, a package selector ("./internal/cart") for go test.
   */
  arg: string;
  /** The value used for `TestEntry.file`: posix relative to the analysed root (or "./pkg" for Go). */
  file: string;
  language: string;
  /** Extra runner flags that apply to this test, e.g. ["--project=main"]. Same in display and argv. */
  extra?: string[];
  /** Human notes shown with the command, e.g. "pnpm not found; using npx". */
  notes?: string[];
}

/** One test after merging all sources. */
export interface PendingTest {
  /** Merge key: normalised posix path, case-folded on Windows. */
  key: string;
  file: string;
  language: string;
  confidence: Confidence;
  reason: string;
  sources: Set<TestSource>;
  /** Absolute path of the test file (a directory for Go packages). */
  abs: string;
  placement: Placement;
}

export interface Check {
  validated: "list" | "collected" | "paths" | "none";
  /** Present only when a check was attempted and failed. */
  reason?: string;
  /** Denominator contribution from a runner list/collect step. */
  total?: number;
  totalSource?: "list" | "collected";
}
