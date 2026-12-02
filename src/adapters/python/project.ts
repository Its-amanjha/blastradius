/**
 * Project state for one Python adapter call: module index, facts, declarations, import
 * bindings and the graph bucket the resolvers write into.
 *
 * Symbol ids are path based (C1): `<file>#<qualname>`. Nothing here imports or runs the
 * analysed project; all syntax comes from helpers/py/br_ast.py.
 */

import type { AdapterContext, FileRef } from "../../core/adapter.js";
import { hashFile } from "../../core/discover.js";
import { weaker } from "../../core/graph.js";
import type { Confidence, GraphEdge, GraphNode, NodeId, NodeKind, Unverified } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import type { FileFacts, PyContainer, PyDecl, PyImport, PyLocalAssign, PyLoop } from "./facts.js";
import { loadFacts } from "./facts.js";
import { ModuleIndex, isConftest, isTestFile, type ModuleResolution } from "./modules.js";
import type { PythonToolchain } from "./toolchain.js";

export interface DeclInfo {
  id: NodeId;
  file: string;
  decl: PyDecl;
  kind: NodeKind;
  exported: boolean;
}

export interface Binding {
  /** "module": `import m` / `import m as x`; "from": `from m import name as x`. */
  kind: "module" | "from";
  /** Dotted module the import names (for "module" bindings: the imported module itself). */
  module: string;
  /** The module file the import resolves to. */
  file: string;
  /** The imported name for "from" bindings. */
  name: string | null;
  /** Confidence of a call that goes through this binding. */
  confidence: Confidence;
}

export interface ResolvedName {
  file: string;
  qualname: string;
  confidence: Confidence;
}

const TASK_DECORATOR_TAILS = new Set(["task", "actor", "shared_task"]);

export function isTaskDecl(decl: PyDecl): boolean {
  return decl.decorators.some((d) => {
    const tail = d.slice(d.lastIndexOf(".") + 1);
    return TASK_DECORATOR_TAILS.has(tail);
  });
}

/** `@pytest.fixture` / `@pytest_asyncio.fixture` / `@fixture`. */
export function fixtureDecorator(decl: PyDecl): string | null {
  for (const d of decl.decorators) {
    if (d.slice(d.lastIndexOf(".") + 1) === "fixture") return d;
  }
  return null;
}

export function isFixtureDecl(decl: PyDecl): boolean {
  return fixtureDecorator(decl) !== null;
}

/** "Cart.total" -> "Cart"; module scope and functions -> null. */
/** "Cart.total" -> "Cart"; a module-scope name -> "". */
export function ownerScope(scope: string): string {
  const idx = scope.lastIndexOf(".");
  return idx < 0 ? "" : scope.slice(0, idx);
}

export function classOfScope(scope: string, declByQualname: Map<string, DeclInfo>): string | null {
  const idx = scope.lastIndexOf(".");
  if (idx < 0) return null;
  const owner = scope.slice(0, idx);
  return declByQualname.get(owner)?.decl.kind === "class" ? owner : null;
}

export function nodeKindOf(decl: PyDecl, testFile: boolean): NodeKind {
  if (decl.kind === "class") return "class";
  if (isTaskDecl(decl)) return "task";
  if (testFile && isTestName(decl.name)) return "test";
  return decl.kind === "method" ? "method" : "function";
}

function isTestName(name: string): boolean {
  return name.startsWith("test");
}

export class Project {
  readonly nodes = new Map<NodeId, GraphNode>();
  readonly edges = new Map<string, GraphEdge>();
  readonly unverified = new Map<string, Unverified>();
  private readonly facts = new Map<string, FileFacts>();
  private readonly declMaps = new Map<string, Map<string, DeclInfo>>();
  private readonly bindingMaps = new Map<string, Map<string, Binding>>();
  /** Per-file lookups built once: these are asked thousands of times per run. */
  private readonly topLevelMaps = new Map<string, Map<string, DeclInfo>>();
  private readonly annotationMaps = new Map<string, Map<string, string[]>>();
  private readonly localAssignMaps = new Map<string, Map<string, PyLocalAssign[]>>();
  private readonly refs: Map<string, FileRef>;

  constructor(
    readonly index: ModuleIndex,
    refs: Map<string, FileRef>,
    private readonly toolchain: PythonToolchain,
    private readonly ctx: AdapterContext,
  ) {
    this.refs = new Map(refs);
    for (const [rel, ref] of refs) {
      if (!this.index.get(rel)) this.refs.set(rel, ref);
    }
  }

  /** Facts for `files` plus the module files their imports point at (two rounds). */
  prepare(files: FileRef[]): void {
    const pending = new Map(files.map((f) => [f.path, f] as const));
    for (let round = 0; round < 3 && pending.size > 0; round += 1) {
      const batch = [...pending.values()];
      pending.clear();
      const loaded = loadFacts(this.toolchain, batch, this.ctx, [...this.refs.keys()], this.ctx.historicalSources);
      for (const ref of batch) {
        const facts = loaded.facts.get(ref.path);
        if (facts) this.facts.set(ref.path, facts);
      }
      for (const ref of batch) {
        const facts = this.facts.get(ref.path);
        if (!facts) continue;
        for (const imported of facts.imports) {
          const target = this.index.resolve(ref.path, imported.module, imported.level);
          if (!target || this.facts.has(target.file)) continue;
          const next = this.refFor(target.file);
          if (next) pending.set(next.path, next);
        }
      }
    }
  }

  /** Load facts for one more file (a conftest, a re-export target, …). */
  ensure(file: string): FileFacts | null {
    const have = this.facts.get(file);
    if (have) return have;
    const ref = this.refFor(file);
    if (!ref) return null;
    const loaded = loadFacts(this.toolchain, [ref], this.ctx, [...this.refs.keys()], this.ctx.historicalSources);
    const facts = loaded.facts.get(file);
    if (facts) this.facts.set(file, facts);
    return facts ?? null;
  }

  refFor(file: string): FileRef | null {
    const known = this.refs.get(file);
    if (known) return known;
    const abs = `${this.ctx.root.replace(/[\\/]+$/, "")}/${file}`;
    const hash = hashFile(abs);
    if (hash === null) return null;
    const ref: FileRef = { path: file, abs, hash };
    this.refs.set(file, ref);
    return ref;
  }

  factsOf(file: string): FileFacts | null {
    return this.facts.get(file) ?? this.ensure(file);
  }

  /** Declarations of a file, with graph nodes added for each. */
  declsOf(file: string): Map<string, DeclInfo> {
    const cached = this.declMaps.get(file);
    if (cached) return cached;
    const map = new Map<string, DeclInfo>();
    const facts = this.factsOf(file);
    if (facts && facts.error === null) {
      const testFile = isTestFile(file);
      for (const decl of facts.decls) {
        const id: NodeId = `${file}#${decl.qualname}`;
        const kind = this.kindOf(decl, testFile);
        const exported = !decl.name.startsWith("_") && !testFile && !isConftest(file);
        const previous = map.get(decl.qualname);
        if (previous && (!isStub(previous.decl) || isStub(decl))) continue;
        map.set(decl.qualname, { id, file, decl, kind, exported });
        const node = this.nodes.get(id);
        if (!node) {
          this.nodes.set(id, {
            id,
            kind,
            name: decl.name,
            language: "python",
            file,
            line: decl.line,
            endLine: decl.endLine,
            exported,
            isTest: kind === "test",
            granularity: "symbol",
          });
        } else {
          // `@t.overload` stubs share the qualname: the symbol is the declaration with the body.
          node.line = decl.line;
          node.endLine = decl.endLine;
          node.kind = kind;
          node.exported = exported;
          node.isTest = kind === "test";
        }
      }
    }
    this.declMaps.set(file, map);
    return map;
  }

  private kindOf(decl: PyDecl, testFile: boolean): NodeKind {
    return nodeKindOf(decl, testFile);
  }
  decl(file: string, qualname: string): DeclInfo | null {
    return this.declsOf(file).get(qualname) ?? null;
  }

  /** Declarations named `name` at module level (or a class itself) in `file`. */
  topLevel(file: string, name: string): DeclInfo | null {
    const map = this.declsOf(file);
    const direct = map.get(name);
    if (direct) return direct;
    let byName = this.topLevelMaps.get(file);
    if (!byName) {
      byName = new Map();
      for (const info of map.values()) {
        if (!info.decl.qualname.includes(".") && !byName.has(info.decl.name)) byName.set(info.decl.name, info);
      }
      this.topLevelMaps.set(file, byName);
    }
    return byName.get(name) ?? null;
  }

  addEdge(edge: GraphEdge): void {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
    const prev = this.edges.get(key);
    if (prev && rank(prev.confidence) >= rank(edge.confidence)) return;
    this.edges.set(key, edge);
  }

  addUnverified(file: string, line: number | undefined, reason: string): void {
    const key = `${file}\u0000${line ?? ""}\u0000${reason}`;
    if (this.unverified.has(key)) return;
    this.unverified.set(key, { file, line, reason, language: "python" });
  }

  attachEntry(id: NodeId, entry: GraphNode["entry"]): void {
    const node = this.nodes.get(id);
    if (node && entry && !node.entry) node.entry = entry;
  }

  /** Import bindings visible in `file`, keyed by the name written in the source. */
  bindingsOf(file: string): Map<string, Binding> {
    const cached = this.bindingMaps.get(file);
    if (cached) return cached;
    const map = new Map<string, Binding>();
    this.bindingMaps.set(file, map);
    const facts = this.factsOf(file);
    if (!facts) return map;

    for (const imp of facts.imports) {
      const target = this.index.resolveImport(file, imp.module, imp.level);
      if (imp.star) {
        this.starBindings(file, map, imp, target);
        continue;
      }
      if (!target) {
        if (imp.level > 0) {
          const written = ".".repeat(imp.level) + (imp.module ?? "");
          this.addUnverified(file, imp.line, `unresolved relative import (${written})`);
        }
        continue;
      }
      const scope: Confidence = imp.scope === "module" ? "resolved" : "inferred";
      const plainImport = imp.level === 0 && imp.module !== null && imp.names.length === 1 && imp.names[0]?.name === imp.module;
      if (plainImport) {
        const alias = imp.names[0]!;
        const key = alias.asname ?? alias.name.split(".")[0]!;
        map.set(key, {
          kind: "module",
          module: alias.name,
          file: target.file,
          name: null,
          confidence: alias.asname || imp.scope !== "module" ? "inferred" : weaker(scope, target.confidence),
        });
        continue;
      }
      const pkg = this.index.packageParts(file).join(".");
      // `from pkg import a, b`: the package's own attribute wins, otherwise the name may be a
      // submodule (`from werkzeug import http` + `http.parse_dict_header()`).
      const owner = imp.module ?? pkg;
      for (const name of imp.names) {
        if (name.name === "*") continue;
        const key = name.asname ?? name.name;
        const local = this.topLevel(target.file, name.name);
        const submodule = local ? null : this.index.submodule(file, owner, name.name);
        if (submodule) {
          map.set(key, {
            kind: "module",
            module: submodule.name,
            file: submodule.file,
            name: null,
            confidence: weaker(scope, submodule.confidence),
          });
          continue;
        }
        map.set(key, {
          kind: "from",
          module: imp.module ?? "",
          file: target.file,
          name: name.name,
          confidence: name.asname || imp.scope !== "module" ? "inferred" : weaker(scope, target.confidence),
        });
      }
    }
    return map;
  }

  /**
   * `from x import *`: the names it brings in are `x`'s `__all__` when that is written out, and
   * otherwise its public top-level names. They resolve at `inferred` confidence: the import
   * says the name exists, not that this use of it is the one meant. When `x` cannot be read or
   * its `__all__` is computed, the site goes under "Can't prove" instead of disappearing.
   */
  private starBindings(
    file: string,
    map: Map<string, Binding>,
    imp: PyImport,
    target: ModuleResolution | null,
  ): void {
    const unknown = "names from import * can't be listed";
    if (!target) {
      this.addUnverified(file, imp.line, unknown);
      return;
    }
    const facts = this.factsOf(target.file);
    if (!facts || facts.error !== null) {
      this.addUnverified(file, imp.line, unknown);
      return;
    }
    if (facts.dunderAllLiteral === false) {
      this.addUnverified(file, imp.line, unknown);
      return;
    }
    const names = facts.dunderAllLiteral === true ? facts.dunderAll : this.publicNames(target.file);
    for (const name of names) {
      if (name === "" || map.has(name)) continue;
      map.set(name, {
        kind: "from",
        module: imp.module ?? "",
        file: target.file,
        name,
        confidence: "inferred",
      });
    }
  }

  /** Module-level names `from file import *` would bring in: public, not starting with `_`. */
  publicNames(file: string): string[] {
    const names = new Set<string>();
    for (const info of this.declsOf(file).values()) {
      if (info.decl.qualname.includes(".")) continue;
      if (info.decl.name.startsWith("_")) continue;
      names.add(info.decl.name);
    }
    return [...names].sort(compareStrings);
  }

  /**
   * Where a `from m import name` binding really lands: the declaration in the target module,
   * a submodule, or one re-export hop through a package `__init__.py`.
   */
  followFrom(binding: Binding, depth = 0): { resolved: ResolvedName; reexport: boolean } | null {
    if (binding.kind !== "from" || binding.name === null) return null;
    const direct = this.topLevel(binding.file, binding.name);
    if (direct) {
      return { resolved: { file: binding.file, qualname: direct.decl.qualname, confidence: binding.confidence }, reexport: false };
    }
    const sub = this.index.submodule(binding.file, binding.module, binding.name);
    if (sub) return null; // a submodule, not a symbol
    if (depth >= 2) return null;
    const inner = this.bindingsOf(binding.file).get(binding.name);
    if (!inner) return null;
    if (inner.kind === "module") {
      return { resolved: { file: inner.file, qualname: inner.name ?? "", confidence: "inferred" }, reexport: false };
    }
    const next = this.followFrom(inner, depth + 1);
    if (!next) return null;
    return { resolved: { ...next.resolved, confidence: "inferred" }, reexport: true };
  }

  /** Resolve a bare imported name (`head`) to a declaration, or null. */
  resolveImported(file: string, head: string): { resolved: ResolvedName; reexport: boolean } | null {
    const binding = this.bindingsOf(file).get(head);
    // A `from x import *` also lands here: its names are bindings, honouring `__all__`.
    if (binding && binding.kind === "from") return this.followFrom(binding);
    return null;
  }

  /** Class of a module-level `name = SomeClass(...)` assignment, when it is a project class. */
  assignedClass(file: string, name: string): ResolvedName | null {
    const facts = this.factsOf(file);
    if (!facts || facts.error !== null) return null;
    for (const assign of facts.assigns) {
      if (assign.name !== name) continue;
      const resolved = this.resolveName(file, assign.value);
      if (!resolved) continue;
      const info = this.decl(resolved.file, resolved.qualname);
      if (info && info.decl.kind === "class") return resolved;
    }
    return null;
  }

  /** Base class declarations of `qualname` that live in the project. */
  baseClasses(file: string, qualname: string): ResolvedName[] {
    const info = this.decl(file, qualname);
    if (!info) return [];
    const out: ResolvedName[] = [];
    for (const base of info.decl.bases) {
      const resolved = this.resolveName(file, base);
      if (resolved) out.push(resolved);
    }
    return out;
  }

  /** Annotation texts that apply to `name` written in `scope`, in source order. */
  annotationTexts(file: string, scope: string, name: string): string[] {
    const facts = this.factsOf(file);
    if (!facts || facts.error !== null) return [];
    let byKey = this.annotationMaps.get(file);
    if (!byKey) {
      byKey = new Map();
      for (const annotation of facts.annotations) {
        const key = annotation.scope + "\u0000" + annotation.name;
        const list = byKey.get(key);
        if (list) list.push(annotation.text);
        else byKey.set(key, [annotation.text]);
      }
      this.annotationMaps.set(file, byKey);
    }
    return [...(byKey.get(scope + "\u0000" + name) ?? [])];
  }

  /** Literal collections of calls bound to `name` in `scope`. */
  containersOf(file: string, scope: string, name: string): PyContainer[] {
    const facts = this.factsOf(file);
    if (!facts || facts.error !== null) return [];
    return facts.containers.filter((container) => container.scope === scope && container.name === name);
  }

  /** `for` bindings of `name` in `scope`, counting only loops that start at or before `line`. */
  loopBindings(file: string, scope: string, name: string, line = Number.MAX_SAFE_INTEGER): PyLoop[] {
    const facts = this.factsOf(file);
    if (!facts || facts.error !== null) return [];
    return facts.loops.filter((loop) => loop.scope === scope && loop.name === name && loop.line <= line);
  }

  /** `classQual` and every base class of it the project can see, nearest first. */
  classLineage(file: string, classQual: string, depth = 0): Array<{ file: string; qualname: string }> {
    if (depth > 6) return [];
    const out = [{ file, qualname: classQual }];
    for (const base of this.baseClasses(file, classQual)) {
      out.push(...this.classLineage(base.file, base.qualname, depth + 1));
    }
    return out;
  }

  /**
   * Annotation texts for `self.<attr>`, from an annotated attribute in any method of the class (or
   * a base) and from an annotated class-body attribute with the same name.
   */
  selfAttributeAnnotations(file: string, classQual: string, attr: string): string[] {
    const name = `self.${attr}`;
    const out: string[] = [];
    for (const owner of this.classLineage(file, classQual)) {
      const facts = this.factsOf(owner.file);
      if (!facts || facts.error !== null) continue;
      for (const annotation of facts.annotations) {
        if (annotation.name === name && ownerScope(annotation.scope) === owner.qualname) out.push(annotation.text);
        else if (annotation.name === attr && annotation.scope === owner.qualname) out.push(annotation.text);
      }
    }
    return out;
  }

  /** Literal collections of calls bound to `self.<attr>` anywhere in the class hierarchy. */
  selfAttributeContainers(file: string, classQual: string, attr: string): PyContainer[] {
    const name = `self.${attr}`;
    const out: PyContainer[] = [];
    for (const owner of this.classLineage(file, classQual)) {
      const facts = this.factsOf(owner.file);
      if (!facts || facts.error !== null) continue;
      for (const container of facts.containers) {
        if (container.name === name && ownerScope(container.scope) === owner.qualname) out.push(container);
        else if (container.name === attr && container.scope === owner.qualname) out.push(container);
      }
    }
    return out;
  }

  /** Function-local bindings of `name` written in `scope`, in source order. */
  localBindings(file: string, scope: string, name: string): PyLocalAssign[] {
    const facts = this.factsOf(file);
    if (!facts || facts.error !== null) return [];
    let byKey = this.localAssignMaps.get(file);
    if (!byKey) {
      byKey = new Map();
      for (const assign of facts.localAssigns) {
        const key = assign.scope + "\u0000" + assign.name;
        const list = byKey.get(key);
        if (list) list.push(assign);
        else byKey.set(key, [assign]);
      }
      this.localAssignMaps.set(file, byKey);
    }
    return byKey.get(scope + "\u0000" + name) ?? [];
  }

  /**
   * `self.<attr> = ...` written by a method of `classQual` or of one of its bases, with the file
   * each binding was written in (a base class may live elsewhere).
   */
  selfAttributeBindings(
    file: string,
    classQual: string,
    attr: string,
    depth = 0,
  ): Array<{ file: string; assign: PyLocalAssign }> {
    if (depth > 6) return [];
    const name = `self.${attr}`;
    const out: Array<{ file: string; assign: PyLocalAssign }> = [];
    const facts = this.factsOf(file);
    for (const assign of facts?.localAssigns ?? []) {
      if (assign.name !== name || ownerScope(assign.scope) !== classQual) continue;
      out.push({ file, assign });
    }
    for (const base of this.baseClasses(file, classQual)) {
      out.push(...this.selfAttributeBindings(base.file, base.qualname, attr, depth + 1));
    }
    return out;
  }

  /** Resolve a dotted name written in `file` to a project declaration (no call semantics). */
  resolveName(file: string, dotted: string, depth = 0): ResolvedName | null {
    if (depth > 6) return null;
    const head = dotted.split(".")[0]!;
    const local = this.declsOf(file).get(dotted) ?? this.topLevel(file, dotted);
    if (local) return { file, qualname: local.decl.qualname, confidence: "resolved" };

    const binding = this.bindingsOf(file).get(head);
    if (!binding) return null;
    if (binding.kind === "from") {
      const followed = this.followFrom(binding);
      if (!followed) return null;
      if (dotted.includes(".")) {
        const rest = dotted.slice(head.length + 1);
        return this.resolveName(followed.resolved.file, rest, depth + 1);
      }
      return followed.resolved;
    }
    const moduleSegments = binding.module.split(".");
    const segments = dotted.split(".");
    if (segments[0] !== head) return null;
    let restSegments: string[] | null = null;
    if (segments.length > moduleSegments.length && moduleSegments.every((s, i) => segments[i] === s)) {
      restSegments = segments.slice(moduleSegments.length);
    } else if (segments.length > 1) {
      // `import a.b as m` (aliased) or `import a.b` used as `a.fn`.
      restSegments = segments.slice(1);
    }
    if (!restSegments || restSegments.length === 0) return null;
    const rest = restSegments.join(".");
    const target = this.decl(binding.file, rest) ?? this.topLevel(binding.file, rest);
    if (target) return { file: binding.file, qualname: target.decl.qualname, confidence: binding.confidence };
    // Re-exported by the module (`aiohttp/web.py`: `from .web_app import Application`).
    if (binding.file === file) return null;
    const reexported = this.resolveName(binding.file, rest, depth + 1);
    return reexported && { ...reexported, confidence: "inferred" };
  }

  /** True when `file` has an import that resolves to `targetFile`. */
  importsFile(file: string, targetFile: string): boolean {
    const facts = this.factsOf(file);
    if (!facts) return false;
    for (const imp of facts.imports) {
      const target = this.index.resolve(file, imp.module, imp.level);
      if (target?.file === targetFile) return true;
    }
    for (const binding of this.bindingsOf(file).values()) {
      if (binding.file === targetFile) return true;
    }
    return false;
  }

  /** Graph document built so far, sorted deterministically. */
  graph(): { nodes: GraphNode[]; edges: GraphEdge[]; unverified: Unverified[] } {
    const nodes = [...this.nodes.values()].sort((a, b) => compareStrings(a.file, b.file) || compareStrings(a.id, b.id));
    const edges = [...this.edges.values()].sort(
      (a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || compareStrings(a.kind, b.kind) || a.line - b.line,
    );
    const unverified = [...this.unverified.values()].sort(
      (a, b) => compareStrings(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compareStrings(a.reason, b.reason),
    );
    return { nodes, edges, unverified };
  }
}

/** An `@t.overload` stub: a `def` whose body is only `...` (one line, or `endLine` at the def). */
export function isStub(decl: PyDecl): boolean {
  return decl.endLine <= decl.line;
}

function rank(c: Confidence): number {
  return c === "resolved" ? 3 : c === "inferred" ? 2 : c === "name-match" ? 1 : 0;
}
