/**
 * Runs helpers/py/br_ast.py once per batch and caches the per-file facts (C3).
 *
 * Facts are keyed by file content hash, namespace `python@<helper version>`, so a file only
 * costs a Python call when its bytes change. The helper is never imported and the analysed
 * project is never executed: it only parses source with `ast`.
 */

import { fileURLToPath } from "node:url";
import type { AdapterContext, FileRef } from "../../core/adapter.js";
import { Cache } from "../../core/cache.js";
import { run } from "../../core/proc.js";
import type { PythonToolchain } from "./toolchain.js";

export const HELPER_VERSION = 1;
export const CACHE_NAMESPACE = `python@${HELPER_VERSION}`;
/** dist/adapters/python/facts.js -> <package root>/helpers/py/br_ast.py */
export const HELPER_PATH = fileURLToPath(new URL("../../../helpers/py/br_ast.py", import.meta.url));

export type DeclKind = "function" | "async_function" | "class" | "method";

export interface ArgFact {
  /** Source text of the argument. */
  text: string;
  /** Present for string literals: the literal value. */
  str?: string;
  /** Present for Name/Attribute arguments: the dotted text. */
  dotted?: string;
}

export interface PyDecl {
  qualname: string;
  name: string;
  kind: DeclKind;
  line: number;
  endLine: number;
  decorators: string[];
  decoratorArgs: Record<string, string>;
  decoratorKeywords: Record<string, string[]>;
  /** Line of each decorator, in source order (registration sites). */
  decoratorLines: number[];
  params: string[];
  bases: string[];
  signature: string;
}

export interface PyImportName {
  name: string;
  asname: string | null;
}

export interface PyImport {
  line: number;
  module: string | null;
  level: number;
  names: PyImportName[];
  star: boolean;
  scope: "module" | "function" | "try" | "if";
}

export interface PyCall {
  line: number;
  scope: string;
  callee: string | null;
  args: ArgFact[];
  keywords: Record<string, ArgFact>;
  /** True only for calls written inside a module-level `if __name__ == "__main__":`. */
  inMainBlock?: boolean;
}

export interface PyAssign {
  line: number;
  name: string;
  value: string;
}

export interface PyDynamic {
  line: number;
  scope: string;
  reason: string;
}

export interface FileFacts {
  file: string;
  error: { line: number; msg: string } | null;
  decls: PyDecl[];
  imports: PyImport[];
  calls: PyCall[];
  assigns: PyAssign[];
  dunderAll: string[];
  dunderAllLine: number | null;
  mainBlock: boolean;
  /** Line of the module-level `if __name__ == "__main__":`, null when absent. */
  mainBlockLine: number | null;
  dynamic: PyDynamic[];
}

export interface HelperResult {
  ok: boolean;
  files: FileFacts[];
  error?: string;
}

/** The in-memory fact cache for this process, keyed by absolute path + content hash. */
const memo = new Map<string, FileFacts>();

export function memoKey(ref: FileRef): string {
  return `${ref.abs}\u0000${ref.hash}`;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function normaliseFacts(raw: unknown): FileFacts | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.file !== "string") return null;
  const error =
    r.error && typeof r.error === "object" && typeof (r.error as { msg?: unknown }).msg === "string"
      ? { line: Number((r.error as { line?: unknown }).line) || 1, msg: (r.error as { msg: string }).msg }
      : null;
  return {
    file: r.file,
    error,
    decls: Array.isArray(r.decls) ? (r.decls as PyDecl[]) : [],
    imports: Array.isArray(r.imports) ? (r.imports as PyImport[]) : [],
    calls: Array.isArray(r.calls) ? (r.calls as PyCall[]) : [],
    assigns: Array.isArray(r.assigns) ? (r.assigns as PyAssign[]) : [],
    dunderAll: strings(r.dunderAll),
    dunderAllLine: typeof r.dunderAllLine === "number" ? r.dunderAllLine : null,
    mainBlock: r.mainBlock === true,
    mainBlockLine: typeof r.mainBlockLine === "number" ? r.mainBlockLine : null,
    dynamic: Array.isArray(r.dynamic) ? (r.dynamic as PyDynamic[]) : [],
  };
}

/**
 * One helper process. `sources` overrides the disk read per path (used for old revisions).
 * Never throws: a broken helper (or a project file named json.py shadowing the stdlib) is
 * reported as `ok: false` and the caller degrades.
 */
export function runHelper(
  toolchain: PythonToolchain,
  root: string,
  paths: string[],
  sources?: Record<string, string>,
): HelperResult {
  const payload: Record<string, unknown> = { root, files: paths };
  if (sources && Object.keys(sources).length > 0) payload.sources = sources;
  const result = run(toolchain.exe, [...toolchain.prefix, "-I", "-S", HELPER_PATH], {
    input: JSON.stringify(payload),
    timeoutMs: 120_000,
  });
  if (!result.ok) {
    return { ok: false, files: [], error: (result.error ?? result.stderr.trim()) || `exit ${result.status}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (err) {
    return { ok: false, files: [], error: `invalid helper JSON: ${(err as Error).message}` };
  }
  const doc = parsed as { helper?: unknown; files?: unknown };
  if (doc.helper !== "br_ast" || !Array.isArray(doc.files)) {
    return { ok: false, files: [], error: "unexpected helper output" };
  }
  const files = doc.files.map(normaliseFacts).filter((f): f is FileFacts => f !== null);
  return { ok: true, files };
}

export interface LoadedFacts {
  facts: Map<string, FileFacts>;
  /** Files that could not be analysed (helper failure or a file that produced no facts). */
  failed: FileRef[];
  error: string | null;
}

/**
 * Facts for `refs`, from the in-memory memo, then the disk cache, then one helper call for
 * the misses. `livePaths` is the full project file list used to prune stale cache entries.
 */
export function loadFacts(
  toolchain: PythonToolchain,
  refs: FileRef[],
  ctx: AdapterContext,
  livePaths: string[],
): LoadedFacts {
  const out = new Map<string, FileFacts>();
  const cache = Cache.load(ctx.cacheDir);
  const misses: FileRef[] = [];

  for (const ref of refs) {
    const cached = memo.get(memoKey(ref));
    if (cached) {
      out.set(ref.path, cached);
      continue;
    }
    const disk = cache.get(CACHE_NAMESPACE, ref.path, ref.hash);
    const facts = disk === undefined ? null : normaliseFacts(disk);
    if (facts && facts.file === ref.path) {
      out.set(ref.path, facts);
      memo.set(memoKey(ref), facts);
      continue;
    }
    misses.push(ref);
  }

  let error: string | null = null;
  const failed: FileRef[] = [];
  if (misses.length > 0) {
    const result = runHelper(toolchain, ctx.root, misses.map((ref) => ref.path));
    if (!result.ok) {
      error = result.error ?? "helper failed";
      failed.push(...misses);
    } else {
      const byPath = new Map(result.files.map((f) => [f.file, f]));
      for (const ref of misses) {
        const facts = byPath.get(ref.path);
        if (!facts) {
          failed.push(ref);
          continue;
        }
        out.set(ref.path, facts);
        memo.set(memoKey(ref), facts);
        cache.set(CACHE_NAMESPACE, ref.path, ref.hash, facts);
      }
    }
    if (livePaths.length > 0) cache.prune(CACHE_NAMESPACE, livePaths);
    cache.save();
  }
  return { facts: out, failed, error };
}

/** Test hook: forget all memoised facts (cache.json still applies). */
export function clearFactMemo(): void {
  memo.clear();
}
