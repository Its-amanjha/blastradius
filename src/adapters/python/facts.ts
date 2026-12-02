/**
 * Runs helpers/py/br_ast.py once per batch and caches the per-file facts (C3).
 *
 * Facts are keyed by file content hash, namespace `python@<helper version>`, so a file only
 * costs a Python call when its bytes change. The helper is never imported and the analysed
 * project is never executed: it only parses source with `ast`.
 */

import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import path from "node:path";
import type { AdapterContext, FileDiff, FileRef } from "../../core/adapter.js";
import { Cache } from "../../core/cache.js";
import { run } from "../../core/proc.js";
import type { PythonToolchain } from "./toolchain.js";

export const HELPER_VERSION = 9;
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
  /** {parameter: dotted annotation text} for annotated parameters. */
  paramAnnotations?: Record<string, string>;
  bases: string[];
  signature: string;
  /** Dotted texts of the `return <name>` (or `return Call(...)`) values, in source order. */
  returns?: string[];
  /** Dotted texts of the `yield <name>` (or `yield Call(...)`) values, in source order. */
  yields?: string[];
  /** Source text of the return annotation, null when absent. */
  returnAnnotation?: string | null;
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
  /** `BASE[INDEX].members[0](...)`: the receiver shape of a call made through a subscript. */
  viaSubscript?: ViaSubscript;
}

export interface ViaSubscript {
  /** Dotted text of the subscripted value (`headers`, `self.handlers`). */
  base: string;
  /** The index expression, as an argument fact (`{"str": "X"}`, `{"dotted": "key"}`). */
  index: ArgFact;
  /** Attribute names between the subscript and the call, in source order. */
  members: string[];
}

export interface PySubscript {
  line: number;
  scope: string;
  /** Dotted text of the value read through `__getitem__` (`x` in `x[k]`). */
  target: string;
}

export interface PyAssign {
  line: number;
  name: string;
  value: string;
}

/**
 * A binding written inside a def (helper additive field `localAssigns`): `obj = Class(...)`, or
 * `self.router = Class(...)` in a method. `value` is the dotted callee of a direct call, or
 * `null` when the assigned value is anything else (a name that cannot be a class, a literal, a
 * subscript, `await` of a non-name, …). `branch` is true for a binding made inside an
 * if/try/for/while/match, so it may not be the one in force at the call site.
 */
export interface PyLocalAssign {
  line: number;
  scope: string;
  name: string;
  value: string | null;
  /** The dotted name a plain `x = self._info` copies, else null. */
  alias: string | null;
  branch: boolean;
}

/** An annotation as a type fact (helper additive field): `{line, scope, name, text}`. */
export interface PyAnnotation {
  line: number;
  /** Enclosing class/function qualname, or `<module>`. */
  scope: string;
  /** The annotated name: a parameter, a local, a `self.<attr>` or a class attribute. */
  name: string;
  /** Source text of the annotation, subscripts included. */
  text: string;
}

/** A literal collection of calls bound to one name (helper additive field). */
export interface PyContainer {
  line: number;
  scope: string;
  name: string;
  kind: "dict" | "list" | "tuple" | "set";
  /** Dotted callee texts of the literal's elements, in source order. */
  elements: string[];
}

/** `if isinstance(name, Cls):` (helper additive field): lines `line..endLine` see `name` as `type`. */
export interface PyNarrowing {
  line: number;
  endLine: number;
  scope: string;
  name: string;
  type: string;
}

/** An attribute read `receiver.attr` inside a def (helper additive field). */
export interface PyAttr {
  line: number;
  scope: string;
  receiver: string;
  attr: string;
}

/** A `for` target and what it iterates over (helper additive field). */
export interface PyLoop {
  line: number;
  scope: string;
  name: string;
  /** Dotted text of the iterated value (`self.dicts` for `for d in self.dicts`). */
  iterable: string;
  /** Which part of the iterable this name takes. */
  role: "element" | "key" | "value";
  /** Position in a tuple target, when it matters. */
  index: number | null;
}

export interface PyDynamic {
  line: number;
  scope: string;
  reason: string;
}

/**
 * One site where Python runs a method without naming it (`repr(x)` runs `__repr__`, `x == y`
 * runs `__eq__`). `operand` is the dotted text of the value the protocol method is looked up
 * on, `methods` the protocol methods the interpreter tries, in the order it tries them.
 * `kind` says which syntax produced the site (`builtin`, `format`, `str`, `repr`, `compare`,
 * `contains`, `truth`, `iter`, `with`, `getitem`, `setitem`, `delitem`, `call`, `binary`,
 * `unary`); `name` is the builtin function for a `builtin` site.
 */
export interface PyImplicit {
  line: number;
  scope: string;
  kind: string;
  operand: string;
  methods: string[];
  name?: string;
}

export interface FileFacts {
  file: string;
  error: { line: number; msg: string } | null;
  decls: PyDecl[];
  imports: PyImport[];
  calls: PyCall[];
  subscripts: PySubscript[];
  assigns: PyAssign[];
  /** Function-local and `self.<attr>` bindings (helper additive field). */
  localAssigns: PyLocalAssign[];
  /** Sites that run a protocol method the source never names (helper additive field). */
  implicit: PyImplicit[];
  /** Annotation facts for parameters, locals, attributes and class attributes. */
  annotations: PyAnnotation[];
  /** Literal collections of calls, for a container whose element class is provable. */
  containers: PyContainer[];
  /** `for` targets, for a loop variable whose element class is provable. */
  loops: PyLoop[];
  /** `obj.attr` reads inside defs, once per scope (property links). */
  attrs: PyAttr[];
  /** `if isinstance(name, Cls):` bodies, where `name` is a `Cls`. */
  narrowings: PyNarrowing[];
  dunderAll: string[];
  dunderAllLine: number | null;
  /** True: written out as a literal; false: computed; null: no `__all__` assignment. */
  dunderAllLiteral: boolean | null;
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
let memo = new WeakMap<AdapterContext, Map<string, FileFacts | null>>();
const caches = new WeakMap<AdapterContext, Cache>();

export function oldSourcePath(file: string): string {
  return ".blastradius/history/" + file;
}

export function historicalSources(diffs: readonly FileDiff[]): Record<string, string> {
  return Object.fromEntries(diffs.flatMap(diff => diff.oldText === undefined ? [] :
    [[oldSourcePath(diff.file), diff.oldText]]));
}

export function memoKey(ref: FileRef): string {
  return `${ref.abs}\u0000${ref.hash}`;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Only well-formed local bindings; a malformed entry is dropped, never guessed at. */
function localAssigns(value: unknown): PyLocalAssign[] {
  if (!Array.isArray(value)) return [];
  const out: PyLocalAssign[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.scope !== "string" || typeof r.name !== "string") continue;
    if (typeof r.line !== "number") continue;
    out.push({
      line: r.line,
      scope: r.scope,
      name: r.name,
      value: typeof r.value === "string" ? r.value : null,
      alias: typeof r.alias === "string" ? r.alias : null,
      branch: r.branch === true,
    });
  }
  return out;
}

/** Only well-formed implicit sites; a malformed entry is dropped, never guessed at. */
function implicitSites(value: unknown): PyImplicit[] {
  if (!Array.isArray(value)) return [];
  const out: PyImplicit[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.scope !== "string" || typeof r.operand !== "string") continue;
    if (typeof r.line !== "number" || typeof r.kind !== "string") continue;
    const methods = strings(r.methods);
    if (methods.length === 0) continue;
    out.push({
      line: r.line,
      scope: r.scope,
      kind: r.kind,
      operand: r.operand,
      methods,
      ...(typeof r.name === "string" ? { name: r.name } : {}),
    });
  }
  return out;
}

/** Only well-formed type facts; a malformed entry is dropped, never guessed at. */
function annotationFacts(value: unknown): PyAnnotation[] {
  if (!Array.isArray(value)) return [];
  const out: PyAnnotation[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.scope !== "string" || typeof r.name !== "string" || typeof r.text !== "string") continue;
    out.push({ line: typeof r.line === "number" ? r.line : 0, scope: r.scope, name: r.name, text: r.text });
  }
  return out;
}

function containerFacts(value: unknown): PyContainer[] {
  if (!Array.isArray(value)) return [];
  const out: PyContainer[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const kind = r.kind;
    if (typeof r.scope !== "string" || typeof r.name !== "string") continue;
    if (kind !== "dict" && kind !== "list" && kind !== "tuple" && kind !== "set") continue;
    out.push({
      line: typeof r.line === "number" ? r.line : 0,
      scope: r.scope,
      name: r.name,
      kind,
      elements: strings(r.elements),
    });
  }
  return out;
}

function narrowingFacts(value: unknown): PyNarrowing[] {
  if (!Array.isArray(value)) return [];
  const out: PyNarrowing[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.scope !== "string" || typeof r.name !== "string" || typeof r.type !== "string") continue;
    if (typeof r.line !== "number" || typeof r.endLine !== "number") continue;
    out.push({ line: r.line, endLine: r.endLine, scope: r.scope, name: r.name, type: r.type });
  }
  return out;
}

function attrFacts(value: unknown): PyAttr[] {
  if (!Array.isArray(value)) return [];
  const out: PyAttr[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.scope !== "string" || typeof r.receiver !== "string" || typeof r.attr !== "string") continue;
    out.push({ line: typeof r.line === "number" ? r.line : 0, scope: r.scope, receiver: r.receiver, attr: r.attr });
  }
  return out;
}

function loopFacts(value: unknown): PyLoop[] {
  if (!Array.isArray(value)) return [];
  const out: PyLoop[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const role = r.role;
    if (typeof r.scope !== "string" || typeof r.name !== "string" || typeof r.iterable !== "string") continue;
    if (role !== "element" && role !== "key" && role !== "value") continue;
    out.push({
      line: typeof r.line === "number" ? r.line : 0,
      scope: r.scope,
      name: r.name,
      iterable: r.iterable,
      role,
      index: typeof r.index === "number" ? r.index : null,
    });
  }
  return out;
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
    subscripts: Array.isArray(r.subscripts) ? (r.subscripts as PySubscript[]) : [],
    assigns: Array.isArray(r.assigns) ? (r.assigns as PyAssign[]) : [],
    localAssigns: localAssigns(r.localAssigns),
    implicit: implicitSites(r.implicit),
    annotations: annotationFacts(r.annotations),
    containers: containerFacts(r.containers),
    loops: loopFacts(r.loops),
    attrs: attrFacts(r.attrs),
    narrowings: narrowingFacts(r.narrowings),
    dunderAll: strings(r.dunderAll),
    dunderAllLine: typeof r.dunderAllLine === "number" ? r.dunderAllLine : null,
    dunderAllLiteral: typeof r.dunderAllLiteral === "boolean" ? r.dunderAllLiteral : null,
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
  timeoutMs = 120_000,
): HelperResult {
  const payload: Record<string, unknown> = { root, files: paths };
  if (sources && Object.keys(sources).length > 0) payload.sources = sources;
  const result = run(toolchain.exe, [...toolchain.prefix, "-I", "-S", HELPER_PATH], {
    input: JSON.stringify(payload),
    timeoutMs,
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
  sources: Record<string, string> = {},
): LoadedFacts {
  const out = new Map<string, FileFacts>();
  const cache = ctx.cache ?? caches.get(ctx) ?? Cache.load(ctx.cacheDir);
  caches.set(ctx, cache);
  const remembered = memo.get(ctx) ?? new Map<string, FileFacts | null>();
  memo.set(ctx, remembered);
  const old = Object.entries(sources).map(([file, text]) => ({
    abs: path.join(ctx.root, file), path: file, hash: createHash("sha1").update(text).digest("hex"),
  }));
  const namespace = (ref: FileRef) => Object.hasOwn(sources, ref.path) ? CACHE_NAMESPACE + ":history" : CACHE_NAMESPACE;
  const misses: FileRef[] = [];
  const failed: FileRef[] = [];

  for (const ref of [...refs, ...old]) {
    const cached = remembered.get(memoKey(ref));
    if (cached === null) {
      failed.push(ref);
      continue;
    }
    if (cached) {
      out.set(ref.path, cached);
      continue;
    }
    const disk = cache.get(namespace(ref), ref.path, ref.hash);
    const facts = disk === undefined ? null : normaliseFacts(disk);
    if (facts && facts.file === ref.path) {
      out.set(ref.path, facts);
      remembered.set(memoKey(ref), facts);
      continue;
    }
    misses.push(ref);
  }

  let error: string | null = null;
  if (misses.length > 0) {
    const result = runHelper(toolchain, ctx.root, misses.map((ref) => ref.path),
      Object.fromEntries(misses.filter(ref => Object.hasOwn(sources, ref.path)).map(ref => [ref.path, sources[ref.path]!])),
      ctx.analysisBudget?.remaining(120_000));
    if (!result.ok && ctx.analysisBudget && !ctx.analysisBudget.checkpoint()) {
      ctx.analysisBudget.omit(misses.map(ref => ref.path));
    }
    if (!result.ok) {
      error = result.error ?? "helper failed";
      failed.push(...misses);
      for (const ref of misses) remembered.set(memoKey(ref), null);
    } else {
      const byPath = new Map(result.files.map((f) => [f.file, f]));
      for (const ref of misses) {
        const facts = byPath.get(ref.path);
        if (!facts) {
          failed.push(ref);
          remembered.set(memoKey(ref), null);
          continue;
        }
        out.set(ref.path, facts);
        remembered.set(memoKey(ref), facts);
        cache.set(namespace(ref), ref.path, ref.hash, facts);
      }
    }
    if (livePaths.length > 0) cache.prune(CACHE_NAMESPACE, livePaths);
    if (old.length) cache.prune(CACHE_NAMESPACE + ":history", old.map(ref => ref.path));
    if (!ctx.cache) cache.save();
  }
  return { facts: out, failed, error };
}

/** Test hook: forget all memoised facts (cache.json still applies). */
export function clearFactMemo(): void {
  memo = new WeakMap();
}
