/**
 * Symbol-level resolution for Python: same-module calls, from/import calls,
 * `self`/`super()` within the hierarchy, class inheritance, name-match and pytest fixtures.
 *
 * Confidence rules:
 *   resolved  - same module / same class hierarchy / module-level `from m import f` + `f()`
 *   inferred  - `__init__.py` re-export, function-scope or `try` import, aliasing, fixtures
 *   name-match- an unresolved bare call to a name a target also has (CONTRACTS C6.3)
 */

import type { FileRef } from "../../core/adapter.js";
import type { Confidence, GraphEdge, NodeId } from "../../core/model.js";
import type { FileFacts, PyCall, PyContainer, PyDynamic, PyLoop, PyNarrowing } from "./facts.js";
import { dirOf, isConftest, isTestFile } from "./modules.js";
import { classOfScope, fixtureDecorator, isFixtureDecl, isTaskDecl, ownerScope, Project, type ResolvedName } from "./project.js";
import { containerType, plainType } from "./types.js";

export interface Targets {
  ids: Set<NodeId>;
  byName: Map<string, NodeId[]>;
  /**
   * Ids that stand for a target: the target itself plus every enclosing declaration
   * (`base.py#Base` for `base.py#Base.hello`). An edge into a class is an edge into each of
   * its members, so a change to `Base.hello` keeps the `extends` edge from its subclasses.
   */
  related: Set<NodeId>;
}

export function makeTargets(ids: NodeId[]): Targets {
  const byName = new Map<string, NodeId[]>();
  for (const id of ids) {
    const hash = id.lastIndexOf("#");
    if (hash < 0) continue;
    const qualname = id.slice(hash + 1);
    const name = qualname.slice(qualname.lastIndexOf(".") + 1);
    const list = byName.get(name);
    if (list) list.push(id);
    else byName.set(name, [id]);
  }
  const set = new Set(ids);
  const related = new Set<NodeId>(ids);
  for (const id of ids) {
    const hash = id.lastIndexOf("#");
    let cut = id.lastIndexOf(".");
    while (cut > hash) {
      const parent = id.slice(0, cut);
      related.add(parent);
      cut = parent.lastIndexOf(".");
    }
  }
  return { ids: set, byName, related };
}

const DYNAMIC_REASONS: Record<string, string> = {
  getattr: "getattr(obj, name)()",
  "globals-subscript": "globals()[...]",
  "importlib-var": "dynamic import (importlib.import_module(var))",
  getfixturevalue: "request.getfixturevalue(...)",
  "subscript-call": "computed call target (obj[key]())",
  "dynamic-call": "computed call target",
  "star-import": "star import (from m import *)",
  "exec-eval": "exec()/eval()",
};

const TASK_CALL_TAILS = new Set(["delay", "apply_async", "delay_on_commit", "signature"]);

export interface ResolveOptions {
  /** When non-empty, only edges that point at one of these ids are emitted. */
  targets: Targets;
  /** Load conftest.py files for fixture matching (needs the project file list). */
  fixtures: boolean;
  /**
   * A whole-repository `br map` run: there is no change set, so the inherited-member link only
   * covers members a subclass does not override (`br changed` keeps every one of them).
   */
  wholeMap?: boolean;
  /**
   * The symbols `changedSymbols` reported for this run. Only these get the "called implicitly"
   * note, so a whole-repository run (where every declaration is a target) stays free of it.
   */
  changed?: ReadonlySet<NodeId>;
}

/** Python's builtin callables; a free call to one of these names is the builtin. */
const PY_BUILTINS = new Set([
  "abs", "aiter", "all", "anext", "any", "ascii", "bin", "bool", "breakpoint", "bytearray", "bytes",
  "callable", "chr", "classmethod", "compile", "complex", "delattr", "dict", "dir", "divmod",
  "enumerate", "eval", "exec", "filter", "float", "format", "frozenset", "getattr", "globals",
  "hasattr", "hash", "help", "hex", "id", "input", "int", "isinstance", "issubclass", "iter", "len",
  "list", "locals", "map", "max", "memoryview", "min", "next", "object", "oct", "open", "ord", "pow",
  "print", "property", "range", "repr", "reversed", "round", "set", "setattr", "slice", "sorted",
  "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip", "__import__",
]);

/**
 * A name-match guess is only ever a guess about a *free* name. A name that is a parameter, bound
 * by an import, assigned in the file or declared inside another function cannot be this symbol,
 * so no guess is made. Keeps the guess bucket precise on real code (`app(...)` where `app` is a
 * parameter, `patch(...)` from `unittest.mock`, `handler(...)` next to a nested `handler`).
 */
function nameMatchAllowed(
  project: Project,
  file: string,
  facts: FileFacts,
  scope: string,
  name: string,
  target: NodeId,
): boolean {
  const hash = target.lastIndexOf("#");
  if (hash < 0) return false;
  const qualname = target.slice(hash + 1);
  if (qualname.includes(".<locals>.")) return false;
  // A bare call never reaches a method or a nested class: `next(it)` is not `Reader.next`.
  if (qualname.includes(".")) return false;
  // An unbound builtin name is the builtin: `open(path)` in a file that imports no `open`.
  if (PY_BUILTINS.has(name)) return false;
  if (scope !== "<module>") {
    const owner = project.declsOf(file).get(scope);
    if (owner && owner.decl.params.includes(name)) return false;
  }
  if (project.bindingsOf(file).has(name)) return false;
  if (importedHere(facts, name)) return false;
  return !facts.assigns.some((assign) => assign.name === name);
}

/** True when `name` is bound by an import statement, resolvable or not (`from unittest.mock import patch`). */
function importedHere(facts: FileFacts, name: string): boolean {
  for (const imp of facts.imports) {
    for (const imported of imp.names) {
      const key = imported.asname ?? imported.name.split(".")[0]!;
      if (key === name || imported.name === name) return true;
    }
  }
  return false;
}

/**
 * Name-match guesses from files outside the candidate set. A guess comes, by definition, from a
 * file that does not import the target's module, so the import-based candidate set never
 * contains it. Only unresolved bare calls whose name matches a target produce an edge.
 */
export function guessFromOtherFiles(project: Project, others: FileRef[], targets: Targets): void {
  for (const ref of others) {
    const facts = project.factsOf(ref.path);
    if (!facts || facts.error !== null) continue;
    for (const call of facts.calls) {
      const callee = call.callee;
      if (callee === null || call.scope === "<module>" || callee.includes(".")) continue;
      const ids = targets.byName.get(callee);
      if (!ids || resolveCallee(project, ref.path, call.scope, callee, call.line)) continue;
      for (const id of ids) {
        if (!nameMatchAllowed(project, ref.path, facts, call.scope, callee, id)) continue;
        const targetFile = id.slice(0, id.lastIndexOf("#"));
        if (targetFile === ref.path || project.importsFile(ref.path, targetFile)) continue;
        project.addEdge({
          from: nodeIdOf(project, ref.path, call.scope),
          to: id,
          kind: "calls",
          confidence: "name-match",
          file: ref.path,
          line: call.line,
        });
      }
    }
  }
}

/** Declarations, inheritance, calls, references, fixtures and unverified sites. */
export function resolveSymbols(project: Project, candidates: FileRef[], options: ResolveOptions): void {
  const filter = options.targets.ids.size > 0;
  const emit = (edge: GraphEdge): void => {
    if (filter && !options.targets.related.has(edge.to)) return;
    project.addEdge(edge);
  };

  for (const ref of candidates) {
    project.declsOf(ref.path);
  }
  for (const ref of candidates) {
    const facts = project.factsOf(ref.path);
    if (!facts || facts.error !== null) continue;
    resolveExtends(project, ref.path, emit);
    resolveCalls(project, ref.path, facts, options.targets, emit);
    resolveImplicit(project, ref.path, facts, emit);
    resolvePropertyReads(project, ref.path, facts, emit);
  }
  if (filter) linkInheritedMembers(project, options.targets, options.wholeMap === true);
  if (options.changed && options.changed.size > 0) reportUnlinkedDunders(project, options.changed, options.targets);
  if (options.fixtures) resolveFixtures(project, candidates, emit);
}

/**
 * Methods the interpreter runs without the source naming them. A changed one that no site links
 * is listed under `Can't prove` instead of looking harmless: the adapter cannot list the sites it
 * never saw, and saying so is honest.
 */
const IMPLICIT_METHODS = new Set<string>([
  "__repr__", "__str__", "__format__", "__hash__", "__bool__", "__len__", "__contains__",
  "__iter__", "__next__", "__getitem__", "__setitem__", "__delitem__", "__call__",
  "__enter__", "__exit__", "__aenter__", "__aexit__", "__eq__", "__ne__", "__lt__", "__le__",
  "__gt__", "__ge__", "__add__", "__radd__", "__sub__", "__rsub__", "__mul__", "__rmul__",
  "__matmul__", "__rmatmul__", "__truediv__", "__rtruediv__", "__floordiv__", "__rfloordiv__",
  "__mod__", "__rmod__", "__pow__", "__rpow__", "__lshift__", "__rlshift__", "__rshift__",
  "__rrshift__", "__and__", "__rand__", "__or__", "__ror__", "__xor__", "__rxor__", "__neg__",
  "__pos__", "__invert__", "__abs__",
]);

function reportUnlinkedDunders(project: Project, changed: ReadonlySet<NodeId>, targets: Targets): void {
  for (const id of changed) {
    // Only the call that resolves the changed symbols can know whether a site was found; a later
    // hop filters the earlier edges away and would report the same member again.
    if (!targets.ids.has(id)) continue;
    const hash = id.lastIndexOf("#");
    if (hash < 0) continue;
    const qualname = id.slice(hash + 1);
    const name = qualname.slice(qualname.lastIndexOf(".") + 1);
    if (!IMPLICIT_METHODS.has(name)) continue;
    let linked = false;
    for (const edge of project.edges.values()) {
      if (edge.to === id) {
        linked = true;
        break;
      }
    }
    if (linked) continue;
    const file = id.slice(0, hash);
    const info = project.decl(file, qualname);
    const owner = qualname.includes(".") ? qualname.slice(0, qualname.lastIndexOf(".")) : "";
    project.addUnverified(file, info?.decl.line, `${owner}${owner ? "." : ""}${name} is called implicitly; sites can't be listed`);
  }
}

/**
 * Inheritance carries members: a change to `Base.hello` reaches every class that extends `Base`,
 * because those classes inherit the method. The `extends` edge points at the base *class*, so
 * without this link a base-method change never reaches its subclasses. Only classes the run has
 * already found (an `extends` edge into the class exists) are linked, so a class nobody extends
 * adds nothing.
 *
 * `onlyUnoverridden` is the whole-map mode: every declaration is a target there, so the link
 * would claim a class references every inherited member it never mentions. A member the subclass
 * defines itself is not inherited at all (its own body is the dependency), so it is skipped.
 */
function linkInheritedMembers(project: Project, targets: Targets, onlyUnoverridden: boolean): void {
  const subclasses = new Map<NodeId, GraphEdge[]>();
  for (const edge of project.edges.values()) {
    if (edge.kind !== "extends") continue;
    const list = subclasses.get(edge.to);
    if (list) list.push(edge);
    else subclasses.set(edge.to, [edge]);
  }
  if (subclasses.size === 0) return;
  for (const id of targets.ids) {
    const hash = id.lastIndexOf("#");
    if (hash < 0) continue;
    const file = id.slice(0, hash);
    let qualname = id.slice(hash + 1);
    if (qualname.includes(".<locals>.")) continue;
    // Building or raising a subclass never runs `__repr__`/`__eq__`/...; their real sites
    // (`repr(x)`, `a == b`) are linked straight to the defining method by resolveImplicit.
    if (IMPLICIT_METHODS.has(qualname.slice(qualname.lastIndexOf(".") + 1))) continue;
    // Same for a property: building a subclass never reads it, and a read (`req.forwarded`) is
    // linked straight to the defining property by resolvePropertyReads.
    const member = project.decl(file, qualname);
    if (member && isPropertyDecl(member.decl)) continue;
    for (let cut = qualname.lastIndexOf("."); cut > 0; cut = qualname.lastIndexOf(".")) {
      qualname = qualname.slice(0, cut);
      for (const extendsEdge of subclasses.get(`${file}#${qualname}`) ?? []) {
        if (onlyUnoverridden && overrides(project, extendsEdge.from, id)) continue;
        project.addEdge({
          from: extendsEdge.from,
          to: id,
          kind: "references",
          confidence: extendsEdge.confidence,
          file: extendsEdge.file,
          line: extendsEdge.line,
        });
      }
    }
  }
}

/** True when `subclassId` declares the member `memberId` again (so it is not inherited). */
function overrides(project: Project, subclassId: NodeId, memberId: NodeId): boolean {
  const subHash = subclassId.lastIndexOf("#");
  const memberHash = memberId.lastIndexOf("#");
  if (subHash < 0 || memberHash < 0) return false;
  const subclass = subclassId.slice(subHash + 1);
  const member = memberId.slice(memberHash + 1).split(".").pop();
  return member !== undefined && project.decl(subclassId.slice(0, subHash), `${subclass}.${member}`) !== null;
}

function nodeIdOf(project: Project, file: string, scope: string): NodeId {
  if (scope === "<module>") return file;
  const info = project.decl(file, scope);
  return info ? info.id : `${file}#${scope}`;
}

function resolveExtends(project: Project, file: string, emit: (edge: GraphEdge) => void): void {
  for (const info of project.declsOf(file).values()) {
    if (info.kind !== "class") continue;
    for (const base of info.decl.bases) {
      const target = project.resolveName(file, base);
      if (!target) continue;
      emit({
        from: info.id,
        to: `${target.file}#${target.qualname}`,
        kind: "extends",
        confidence: target.confidence,
        file,
        line: info.decl.line,
      });
    }
  }
}

function resolveCalls(
  project: Project,
  file: string,
  facts: FileFacts,
  targets: Targets,
  emit: (edge: GraphEdge) => void,
): void {
  for (const call of facts.calls) {
    const from = nodeIdOf(project, file, call.scope);
    const callee = call.callee;

    if (call.viaSubscript) {
      // `headers[key].lower()`: the receiver is one element of a container, never a name.
      const element = resolveSubscriptCall(project, file, call);
      if (element) {
        emit({
          from,
          to: `${element.file}#${element.qualname}`,
          kind: "calls",
          confidence: "inferred",
          file,
          line: call.line,
        });
      } else if (!isTestFile(file) && !isConftest(file)) {
        project.addUnverified(file, call.line, `call on a subscript of unknown type (${subscriptText(call)})`);
      }
      resolveReferences(project, file, call, true, emit);
      continue;
    }
    if (callee === null) {
      project.addUnverified(file, call.line, dynamicMessage(facts, call));
      continue;
    }
    if (callee.endsWith(".getfixturevalue")) {
      project.addUnverified(file, call.line, DYNAMIC_REASONS.getfixturevalue!);
      continue;
    }

    // Module-level calls (scripts, `if __name__ == "__main__"`, decorator arguments) are
    // not edges: the fixture answer keys only assert symbol-to-symbol references, and a
    // module body is not a symbol the BFS can start from.
    if (call.scope === "<module>") continue;

    const resolved = resolveCallee(project, file, call.scope, callee, call.line);
    if (resolved) {
      // Calling a class instantiates it, so the edge belongs to `__init__` (a signature change
      // there is a breaking change at every construction site).
      const target = instantiationTarget(project, resolved);
      emit({
        from,
        to: `${target.file}#${target.qualname}`,
        kind: "calls",
        confidence: target.confidence,
        file,
        line: call.line,
      });
      resolveReferences(project, file, call, true, emit);
      continue;
    }

    const task = taskDispatchReason(project, file, callee);
    if (task !== null) {
      project.addUnverified(file, call.line, task);
      continue;
    }

    // A method call on a value whose type this analysis does not track: `d.method()`,
    // `self.pool.close()`. The call is real and unattributable, so it is listed, never dropped.
    // Test and conftest files are skipped: their receivers are the test framework's objects, and
    // their fixtures are already matched by name, so listing them would bury the production sites.
    if (!isTestFile(file) && !isConftest(file)) {
      const receiver = unprovenReceiverReason(project, file, facts, call);
      if (receiver !== null) project.addUnverified(file, call.line, receiver);
    }

    // CONTRACTS C6.3: an unresolved bare call whose name matches a target, in a file that
    // does not import the target's module.
    const segments = callee.split(".");
    if (segments.length === 1) {
      for (const id of targets.byName.get(callee) ?? []) {
        const hash = id.lastIndexOf("#");
        if (hash < 0) continue;
        if (!nameMatchAllowed(project, file, facts, call.scope, callee, id)) continue;
        const targetFile = id.slice(0, hash);
        if (targetFile === file) continue;
        if (project.importsFile(file, targetFile)) continue;
        emit({ from, to: id, kind: "calls", confidence: "name-match", file, line: call.line });
      }
    }
    resolveReferences(project, file, call, true, emit);
  }
}

/**
 * Why a call on a receiver of unknown type cannot be attributed, or null when the receiver says
 * nothing useful. Two cases are reported, and nothing else: a parameter whose annotation names a
 * project class (the class is known, the attribute is not), and a name this file binds to
 * something that is not provably a direct class call (a value from a factory, a branch, a
 * literal). The second case is exactly where the local-receiver rule refuses to guess, so the
 * site is listed instead of silently dropped. Test and conftest files are exempt.
 */
function unprovenReceiverReason(
  project: Project,
  file: string,
  facts: FileFacts,
  call: PyCall,
): string | null {
  const callee = call.callee;
  if (callee === null) return null;
  const segments = callee.split(".");
  if (segments.length < 2) return null;
  const head = segments[0]!;
  if (head === "cls" || head === "super") return null;
  if (head === "self") {
    if (segments.length < 3) return null;
    const classQual = classOfScope(call.scope, project.declsOf(file));
    if (!classQual) return null;
    const bindings = project.selfAttributeBindings(file, classQual, segments[1]!);
    const named = bindings.some((binding) => namesProjectDeclaration(project, binding.file, binding.assign.value));
    return named ? `call on a receiver of unknown type (${callee})` : null;
  }

  const owner = project.declsOf(file).get(call.scope);
  const annotation = owner?.decl.paramAnnotations?.[head];
  if (annotation) {
    const resolved = project.resolveName(file, annotation);
    const info = resolved ? project.decl(resolved.file, resolved.qualname) : null;
    if (info && info.decl.kind === "class") return `call on a receiver of unknown type (${callee})`;
  }
  if (segments.length > 2) return null; // `a.b.c()`: only a one-step receiver is tracked
  const bindings = project.localBindings(file, call.scope, head);
  const named = bindings.some((binding) => namesProjectDeclaration(project, file, binding.value));
  return named ? `call on a receiver of unknown type (${callee})` : null;
}

/**
 * True when a recorded binding value names a declaration in this project. A binding to a literal,
 * a parameter, an attribute read or a third-party call names nothing, and a call on such a receiver
 * (`traces = []` then `traces.append(...)`) is not worth a `Can't prove` line.
 */
function namesProjectDeclaration(project: Project, file: string, value: string | null): boolean {
  return value !== null && project.resolveName(file, value) !== null;
}

/** A function or class passed as a value (never at module level, so registration calls stay clean). */
function resolveReferences(
  project: Project,
  file: string,
  call: PyCall,
  insideFunction: boolean,
  emit: (edge: GraphEdge) => void,
): void {
  if (!insideFunction || call.scope === "<module>") return;
  const from = nodeIdOf(project, file, call.scope);
  const args = [...call.args, ...Object.values(call.keywords)];
  for (const arg of args) {
    if (!arg.dotted) continue;
    const target = project.resolveName(file, arg.dotted);
    if (!target || target.file === file) continue;
    emit({
      from,
      to: `${target.file}#${target.qualname}`,
      kind: "references",
      confidence: target.confidence,
      file,
      line: call.line,
    });
  }
}

/**
 * Implicit protocol calls: `repr(x)`, `str(x)`, `x == y`, `len(x)`, `for _ in x`, `x[k]`,
 * `with x:`, `x + y`, `x(...)` on an instance. The site is linked to the method at `inferred`
 * confidence when the class of the operand is known, following project base classes.
 */
function resolveImplicit(
  project: Project,
  file: string,
  facts: FileFacts,
  emit: (edge: GraphEdge) => void,
): void {
  for (const site of facts.implicit) {
    // A module body is not a symbol the reverse search can start from (same rule as calls).
    if (site.scope === "<module>") continue;
    if (site.kind === "builtin" && shadowedBuiltin(project, file, facts, site.scope, site.name ?? site.operand)) continue;
    const owner = instanceClass(project, file, site.scope, site.operand, site.line);
    if (!owner) continue; // the class of the operand is not known: no guess is made
    const method = firstProtocolMethod(project, owner, site.methods);
    if (!method) continue;
    emit({
      from: nodeIdOf(project, file, site.scope),
      to: `${method.file}#${method.qualname}`,
      kind: "calls",
      confidence: "inferred",
      file,
      line: site.line,
    });
  }
}

/**
 * `info.current_app` runs the `current_app` property body. A read is linked to the property, at
 * `inferred`, only when the receiver's class is known and the member really is a property.
 */
function resolvePropertyReads(project: Project, file: string, facts: FileFacts, emit: (edge: GraphEdge) => void): void {
  for (const read of facts.attrs) {
    if (read.scope === "<module>") continue;
    const owner = valueClass(project, file, read.scope, read.receiver, read.line) ??
      instanceClass(project, file, read.scope, read.receiver, read.line);
    if (!owner) continue;
    const member = findInHierarchy(project, owner.file, owner.qualname, read.attr);
    if (!member) continue;
    const info = project.decl(member.file, member.qualname);
    if (!info || info.decl.kind === "class") continue;
    if (!isPropertyDecl(info.decl)) continue;
    emit({ from: nodeIdOf(project, file, read.scope), to: member.file + "#" + member.qualname, kind: "calls", confidence: "inferred", file, line: read.line });
  }
}

/** The first protocol method the class really has, following project base classes. */
function firstProtocolMethod(project: Project, owner: ResolvedName, methods: string[]): ResolvedName | null {
  for (const method of methods) {
    const member = findInHierarchy(project, owner.file, owner.qualname, method);
    if (member) return member;
  }
  return null;
}

/**
 * A name this file binds to something else is not the builtin: `for repr in ...`, a local
 * `def print(...)`, `from pprint import pprint`. Skipping these keeps a project's own helper from
 * being read as a protocol call.
 */
function shadowedBuiltin(project: Project, file: string, facts: FileFacts, scope: string, name: string): boolean {
  if (project.topLevel(file, name)) return true;
  if (project.bindingsOf(file).has(name)) return true;
  const owner = project.declsOf(file).get(scope);
  if (owner?.decl.params.includes(name)) return true;
  if (facts.assigns.some((assign) => assign.name === name)) return true;
  return facts.localAssigns.some((assign) => assign.name === name);
}

/**
 * The class of the value a protocol site runs on, using only the receiver facts the adapter
 * already resolves: a local `obj = Class(...)`, a `self.<attr> = Class(...)` (or a one-line
 * property), a module-level instance, or a parameter annotated with a project class. Anything
 * else returns null, so no site is invented for an operand whose type is unknown.
 */
function instanceClass(project: Project, file: string, scope: string, operand: string, line: number): ResolvedName | null {
  const segments = operand.split(".");
  const head = segments[0]!;
  if (head === "self" || head === "cls") {
    const classQual = classOfScope(scope, project.declsOf(file));
    if (!classQual) return null;
    return followAttributes(project, { file, qualname: classQual, confidence: "inferred" }, segments.slice(1));
  }
  if (head === "super") return null;
  const start =
    localReceiverClass(project, file, scope, head, line) ??
    project.assignedClass(file, head) ??
    annotatedParameterClass(project, file, scope, head);
  if (!start) return null;
  return followAttributes(project, start, segments.slice(1));
}

/** `app.router` -> the class of `router` on the class of `app`. */
function followAttributes(project: Project, owner: ResolvedName, attributes: string[]): ResolvedName | null {
  let current = owner;
  for (const attribute of attributes) {
    const next = selfAttributeClass(project, current.file, current.qualname, attribute);
    if (!next) return null;
    current = next;
  }
  return current;
}

/** `def handle(cart: Cart)`: the annotation names a project class, so the operand is typed. */
function annotatedParameterClass(project: Project, file: string, scope: string, name: string): ResolvedName | null {
  const owner = project.declsOf(file).get(scope);
  const annotation = owner?.decl.paramAnnotations?.[name];
  if (!annotation) return null;
  const resolved = project.resolveName(file, annotation);
  if (!resolved) return null;
  const info = project.decl(resolved.file, resolved.qualname);
  if (!info || info.decl.kind !== "class") return null;
  return { file: resolved.file, qualname: resolved.qualname, confidence: "inferred" };
}

/** A call whose callee is a class is an instantiation: the target is `Class.__init__`. */
function instantiationTarget(project: Project, resolved: ResolvedName): ResolvedName {
  const info = project.decl(resolved.file, resolved.qualname);
  if (!info || info.decl.kind !== "class") return resolved;
  const init = project.decl(resolved.file, `${resolved.qualname}.__init__`);
  return init ? { file: resolved.file, qualname: init.decl.qualname, confidence: resolved.confidence } : resolved;
}

function dynamicMessage(facts: FileFacts, call: PyCall): string {
  const at = facts.dynamic.filter((d): d is PyDynamic => d.line === call.line && (d.scope === call.scope || d.scope === "<module>"));
  const reason = at[0]?.reason;
  return (reason && DYNAMIC_REASONS[reason]) || "computed call target";
}

function resolveCallee(
  project: Project,
  file: string,
  scope: string,
  callee: string,
  line: number,
): ResolvedName | null {
  const segments = callee.split(".");
  const head = segments[0]!;
  const rest = segments.slice(1).join(".");
  const decls = project.declsOf(file);
  const classQual = classOfScope(scope, decls);

  if ((head === "self" || head === "cls") && classQual && segments.length > 1) {
    const member = findInHierarchy(project, file, classQual, rest);
    if (member) return member;
  }
  if (head === "super" && classQual && segments.length > 1) {
    // `super()` means the parent class: never the override that encloses the call.
    const member = findInParents(project, file, classQual, rest);
    if (member) return member;
  }

  if (scope !== "<module>") {
    const nested = decls.get(`${scope}.<locals>.${head}`);
    if (nested) return { file, qualname: nested.decl.qualname, confidence: "resolved" };
  }
  const local = project.topLevel(file, head);
  if (local) {
    if (segments.length === 1) return { file, qualname: local.decl.qualname, confidence: "resolved" };
    // `Class.method()` / `function.attribute` -- only class members resolve here.
    const member = decls.get(callee);
    if (member) return { file, qualname: member.decl.qualname, confidence: "resolved" };
    // A parameter or a local binding can shadow a module-level name of the same spelling (a test
    // whose `router` parameter hides the `router` fixture function): keep going instead of stopping.
  }
  if (classQual) {
    const sibling = decls.get(`${classQual}.${head}`);
    if (sibling && segments.length === 1) return { file, qualname: sibling.decl.qualname, confidence: "resolved" };
  }

  const imported = project.resolveImported(file, head);
  if (imported) {
    if (segments.length === 1) return imported.resolved;
    const member = project.decl(imported.resolved.file, rest);
    if (member) {
      return { file: imported.resolved.file, qualname: member.decl.qualname, confidence: imported.resolved.confidence };
    }
    return null;
  }

  const bound = resolveBoundReceiver(project, file, scope, callee, line);
  if (bound) return bound;
  const typed = resolveTypedReceiver(project, file, scope, callee, line);
  if (typed) return typed;
  return project.resolveName(file, callee);
}

/** The project class a dotted name holds, when that name is a class declaration. */
function classNamed(project: Project, file: string, dotted: string): ResolvedName | null {
  const resolved = project.resolveName(file, dotted);
  if (!resolved) return null;
  const info = project.decl(resolved.file, resolved.qualname);
  if (!info || info.decl.kind !== "class") return null;
  return { file: resolved.file, qualname: resolved.qualname, confidence: "inferred" };
}

/**
 * What `callee(...)` produces: the class itself for a constructor, or the written return type of a
 * project function (`def make_mocked_request(...) -> Request`). Anything else is unknown.
 */
/** Nesting of receiver lookups inside call results; mutual attribute chains stop here. */
let receiverDepth = 0;

function callResultClass(
  project: Project,
  file: string,
  callee: string,
  scope?: string,
  line?: number,
): ResolvedName | null {
  const cls = classNamed(project, file, callee);
  if (cls) return cls;
  let resolved: ResolvedName | null = project.resolveName(file, callee);
  // `self.multipart()` / `reader.next()`: the method of the receiver's class.
  const dot = callee.lastIndexOf(".");
  if (!resolved && dot > 0 && scope !== undefined && line !== undefined && receiverDepth < 6) {
    receiverDepth += 1;
    let owner: ResolvedName | null;
    try {
      const receiver = callee.slice(0, dot);
      const own = receiver === "self" || receiver === "cls" ? classOfScope(scope, project.declsOf(file)) : null;
      owner = own ? { file, qualname: own, confidence: "inferred" } : valueClass(project, file, scope, receiver, line);
    } finally {
      receiverDepth -= 1;
    }
    if (owner) resolved = findInHierarchy(project, owner.file, owner.qualname, callee.slice(dot + 1));
  }
  if (!resolved) return null;
  const info = project.decl(resolved.file, resolved.qualname);
  if (!info || info.decl.kind === "class" || !info.decl.returnAnnotation) return null;
  const type = plainType(info.decl.returnAnnotation);
  return type === null ? null : classNamed(project, resolved.file, type);
}

/**
 * `obj = Class(...)` in the same function. The last binding before the call line wins, unless more
 * than one binding exists and any of them is conditional (which one is in force cannot be proven),
 * or the only binding is conditional and the name may also hold a parameter, an import or a
 * module-level value. A binding whose value is not a direct class call never resolves.
 */
function localReceiverClass(project: Project, file: string, scope: string, name: string, line: number): ResolvedName | null {
  const all = project.localBindings(file, scope, name);
  if (all.length === 0) return null;
  const before = all.filter((binding) => binding.line <= line);
  if (before.length === 0) return null;
  if (all.length > 1 && all.some((binding) => binding.branch)) return null;
  const last = before[before.length - 1]!;
  const facts = project.factsOf(file);
  if (last.branch && facts && boundOutside(project, file, facts, scope, name)) return null;
  if (last.value !== null) return callResultClass(project, file, last.value, scope, last.line - 1);
  // `info = self._info`: the copy holds what the source holds, read just before the copy
  // (strictly earlier lines, so `x = x.parent` cannot loop).
  if (last.alias !== null && last.alias !== name) return valueClass(project, file, scope, last.alias, last.line - 1);
  return null;
}

/** True when `name` may hold a value this scope does not bind: a parameter, an import, a module-level assign. */
function boundOutside(project: Project, file: string, facts: FileFacts, scope: string, name: string): boolean {
  const owner = project.declsOf(file).get(scope);
  if (owner?.decl.params.includes(name)) return true;
  if (importedHere(facts, name)) return true;
  return facts.assigns.some((assign) => assign.name === name);
}

/**
 * The class `self.<attr>` holds, from `self.<attr> = Class(...)` in a method of the class or of one
 * of its bases, or from a one-line `@property` that only returns such an attribute. Conflicting or
 * unprovable bindings give nothing.
 */
function selfAttributeClass(
  project: Project,
  file: string,
  classQual: string,
  attr: string,
  depth = 0,
): ResolvedName | null {
  if (depth > 4) return null;
  const annotated = attributeAnnotationClass(project, file, classQual, attr);
  if (annotated) return annotated;
  const bindings = project.selfAttributeBindings(file, classQual, attr);
  if (bindings.length === 0) return propertyClass(project, file, classQual, attr, depth);
  const classes = new Map<string, ResolvedName>();
  for (const binding of bindings) {
    if (binding.assign.branch) return null;
    const alias = binding.assign.alias;
    const cls = binding.assign.value !== null
      ? callResultClass(project, binding.file, binding.assign.value, binding.assign.scope, binding.assign.line - 1)
      : alias !== null && !alias.startsWith("self.") && depth < 4
        ? valueClass(project, binding.file, binding.assign.scope, alias, binding.assign.line - 1)
        : null;
    if (!cls) return null;
    classes.set(`${cls.file}#${cls.qualname}`, cls);
  }
  return classes.size === 1 ? [...classes.values()][0]! : null;
}

/** `@property`, `@cached_property`, `@reify`: an attribute read runs the body. */
function isPropertyDecl(decl: { decorators: string[] }): boolean {
  return decl.decorators.some((d) => {
    const tail = d.slice(d.lastIndexOf(".") + 1);
    return tail === "property" || tail === "cached_property" || tail === "reify";
  });
}

/**
 * A written type for the attribute: a class-body annotation (`_info: "Info | None" = None`) or a
 * `self._info: Info = ...` in a method, anywhere in the project class lineage. One class, or null.
 */
const attributeTypes = new WeakMap<Project, Map<string, ResolvedName | null>>();

function attributeAnnotationClass(project: Project, file: string, classQual: string, attr: string): ResolvedName | null {
  let memo = attributeTypes.get(project);
  if (!memo) attributeTypes.set(project, (memo = new Map()));
  const key = file + "\u0000" + classQual + "\u0000" + attr;
  if (memo.has(key)) return memo.get(key)!;
  memo.set(key, null); // a lineage cycle reads as "unknown"
  const result = attributeAnnotationClassUncached(project, file, classQual, attr);
  memo.set(key, result);
  return result;
}

function attributeAnnotationClassUncached(project: Project, file: string, classQual: string, attr: string): ResolvedName | null {
  const found: Array<ResolvedName | null> = [];
  for (const owner of project.classLineage(file, classQual)) {
    const texts = project.annotationTexts(owner.file, owner.qualname, attr);
    for (const info of project.declsOf(owner.file).values()) {
      if (info.decl.kind === "class" || ownerScope(info.decl.qualname) !== owner.qualname) continue;
      texts.push(...project.annotationTexts(owner.file, info.decl.qualname, `self.${attr}`));
    }
    for (const text of texts) {
      const type = plainType(text);
      if (type !== null) found.push(classNamed(project, owner.file, type));
    }
  }
  return single(found);
}

/**
 * `@property def router(self): return self._router` next to `self._router = UrlDispatcher()` makes
 * `self.router` and `app.router` hold a `UrlDispatcher`. Only a property whose body has exactly one
 * `return <dotted name>` is followed; anything else stays unprovable.
 */
function propertyClass(
  project: Project,
  file: string,
  classQual: string,
  attr: string,
  depth: number,
): ResolvedName | null {
  const member = findInHierarchy(project, file, classQual, attr);
  if (!member) return null;
  const info = project.decl(member.file, member.qualname);
  if (!info) return null;
  if (!isPropertyDecl(info.decl) || info.decl.params.length !== 1) return null;
  // A written return type (`-> HeadersDictProxy`) is a type fact on its own.
  const annotated = info.decl.returnAnnotation ? plainType(info.decl.returnAnnotation) : null;
  const declared = annotated === null ? null : classNamed(project, member.file, annotated);
  if (declared) return declared;
  const returned = info.decl.returns ?? [];
  if (returned.length !== 1) return null;
  const text = returned[0]!;
  if (text.startsWith("self.")) {
    return selfAttributeClass(project, member.file, classQual, text.slice("self.".length), depth + 1);
  }
  return classNamed(project, member.file, text);
}

/**
 * A call on a receiver whose class comes from a local variable or from a `self.<attr>` binding:
 * `obj.set_cookie()` after `obj = Response(...)`, `self.router.add_get()` after
 * `self.router = UrlDispatcher()`. Confidence is `inferred` (constructive, never a guess), and an
 * attribute chain in the middle (`app.router.add_get`) is followed the same way.
 */
function resolveBoundReceiver(
  project: Project,
  file: string,
  scope: string,
  callee: string,
  line: number,
): ResolvedName | null {
  const segments = callee.split(".");
  if (segments.length < 2) return null;
  const head = segments[0]!;
  let owner: ResolvedName | null;
  if (head === "self" || head === "cls") {
    const classQual = classOfScope(scope, project.declsOf(file));
    if (!classQual || segments.length < 3) return null; // `self.method()` is the hierarchy walk
    owner = { file, qualname: classQual, confidence: "inferred" };
  } else if (head === "super") {
    return null;
  } else {
    owner = localReceiverClass(project, file, scope, head, line);
  }
  if (!owner) return null;
  let ownerClass = owner;
  for (const attr of segments.slice(1, -1)) {
    const next = selfAttributeClass(project, ownerClass.file, ownerClass.qualname, attr);
    if (!next) return null;
    ownerClass = next;
  }
  const member = findInHierarchy(project, ownerClass.file, ownerClass.qualname, segments[segments.length - 1]!);
  if (!member) return null;
  return { file: member.file, qualname: member.qualname, confidence: "inferred" };
}

/** The same member on a base class of `classQual` (for `super().member()`). */
function findInParents(
  project: Project,
  file: string,
  classQual: string,
  member: string,
  depth = 0,
): ResolvedName | null {
  if (depth > 6) return null;
  for (const base of project.baseClasses(file, classQual)) {
    const hit = findInHierarchy(project, base.file, base.qualname, member, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function findInHierarchy(
  project: Project,
  file: string,
  classQual: string,
  member: string,
  depth = 0,
): ResolvedName | null {
  if (depth > 6) return null;
  const direct = project.decl(file, `${classQual}.${member}`);
  if (direct) return { file, qualname: direct.decl.qualname, confidence: "resolved" };
  for (const base of project.baseClasses(file, classQual)) {
    const hit = findInHierarchy(project, base.file, base.qualname, member, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** `.delay()` / `.apply_async()` / `send_task("name")`: a task called by name. */
function taskDispatchReason(project: Project, file: string, callee: string): string | null {
  const segments = callee.split(".");
  const tail = segments[segments.length - 1]!;
  if (tail === "send_task") {
    return "celery task invoked by name (send_task)";
  }
  if (segments.length < 2 || !TASK_CALL_TAILS.has(tail)) return null;
  const ownerText = segments.slice(0, -1).join(".");
  const owner = project.resolveName(file, ownerText);
  if (!owner) return null;
  const decl = project.decl(owner.file, owner.qualname);
  if (!decl || !isTaskDecl(decl.decl)) return null;
  return `celery task invoked by name (${ownerText}.${tail})`;
}

// ---------------------------------------------------------------------------
// Typed receivers: annotations, literal containers, loop targets and fixtures
//
// Every link below is `inferred`: the class comes from something written in the source (an
// annotation, a literal of calls, a `for` iterable of a known element type, a fixture's product),
// never from a name that merely looks alike. When two sources disagree, nothing is returned.
// ---------------------------------------------------------------------------

/** Distinct class when exactly one is proven, else null (none, or a conflict). */
function single(classes: Array<ResolvedName | null>): ResolvedName | null {
  const byId = new Map<string, ResolvedName>();
  for (const cls of classes) {
    if (!cls) continue;
    byId.set(`${cls.file}#${cls.qualname}`, cls);
  }
  return byId.size === 1 ? [...byId.values()][0]! : null;
}

/** The distinct class of one element of `dotted`, or null. */
function elementClass(
  project: Project,
  file: string,
  scope: string,
  dotted: string,
  line: number,
  role: "iterate" | "key" | "value",
): ResolvedName | null {
  const found: Array<ResolvedName | null> = [];
  for (const lookup of typeLookups(project, file, scope, dotted)) {
    for (const text of project.annotationTexts(lookup.file, lookup.scope, lookup.name)) {
      const type = containerType(text);
      if (!type) continue;
      const wanted = role === "key" ? type.key : type.element;
      if (role === "key" && type.kind !== "mapping") continue;
      if (role === "iterate" && type.kind === "mapping") {
        found.push(wanted === null ? null : classNamed(project, lookup.file, wanted));
        continue;
      }
      found.push(wanted === null ? null : classNamed(project, lookup.file, wanted));
    }
    for (const container of project.containersOf(lookup.file, lookup.scope, lookup.name)) {
      found.push(literalElementClass(project, lookup.file, container, role));
    }
  }
  return single(found);
}

/** Every element of a literal like `{"a": A(), "b": A()}` is one class, or nothing. */
function literalElementClass(
  project: Project,
  file: string,
  container: PyContainer,
  role: "iterate" | "key" | "value",
): ResolvedName | null {
  // Iterating a dict or reading `.keys()` yields its keys, and a literal's keys are not calls.
  if (container.kind === "dict" && role !== "value") return null;
  return single(container.elements.map((text) => classNamed(project, file, text)));
}

/**
 * The class a value expression holds: a local binding, an annotation (a parameter, a local, a
 * `self.<attr>` or a class attribute with the same name), a `for` target, or the product of the
 * pytest fixture a test parameter names.
 */
function valueClass(
  project: Project,
  file: string,
  scope: string,
  dotted: string,
  line: number,
): ResolvedName | null {
  const segments = dotted.split(".");
  const head = segments[0]!;
  const classQual = classOfScope(scope, project.declsOf(file));

  if (head === "self" || head === "cls") {
    if (!classQual || segments.length < 2) return null;
    return chainThroughAttributes(project, file, classQual, segments.slice(1));
  }
  if (head === "super") return null;

  if (segments.length === 1) {
    // Inside `if isinstance(head, Cls):` the check itself is the type fact, and it wins.
    const narrowed = narrowedClass(project, file, scope, head, line);
    if (narrowed) return narrowed;
    // A written annotation (`box: Box`) is a type fact, so the call is `inferred`; a receiver
    // with no such fact (a literal, an attribute read, a third-party call) stays unproven.
    const sources: Array<ResolvedName | null> = [
      localReceiverClass(project, file, scope, head, line),
      loopClass(project, file, scope, head, line),
      annotationClass(project, file, scope, head),
    ];
    if (isTestFile(file) || isConftest(file)) {
      sources.push(parameterProductClass(project, file, scope, head, 0));
    }
    return single(sources);
  }

  // `obj.attr.member`: the head's class first, then the attributes it exposes.
  const owner = valueClass(project, file, scope, head, line);
  if (!owner) return null;
  return chainThroughAttributes(project, owner.file, owner.qualname, segments.slice(1), owner.file);
}

/** The innermost `isinstance(name, Cls)` body that contains `line`, as a class, or null. */
function narrowedClass(project: Project, file: string, scope: string, name: string, line: number): ResolvedName | null {
  const facts = project.factsOf(file);
  if (!facts || facts.error !== null) return null;
  let best: PyNarrowing | null = null;
  for (const n of facts.narrowings) {
    if (n.scope !== scope || n.name !== name || line < n.line || line > n.endLine) continue;
    if (!best || n.line >= best.line) best = n;
  }
  return best ? classNamed(project, file, best.type) : null;
}

/** Walk `attr.attr` from an owner class through `self.<attr>` bindings and one-line properties. */
function chainThroughAttributes(
  project: Project,
  file: string,
  classQual: string,
  attrs: string[],
  walkFrom = file,
): ResolvedName | null {
  let current: ResolvedName | null = { file: walkFrom, qualname: classQual, confidence: "inferred" };
  for (const attr of attrs) {
    if (!current) return null;
    current = selfAttributeClass(project, current.file, current.qualname, attr);
  }
  return current;
}

/** A plain (non-container) annotation for the name: one class, or nothing. */
function annotationClass(project: Project, file: string, scope: string, name: string): ResolvedName | null {
  const found: Array<ResolvedName | null> = [];
  for (const lookup of typeLookups(project, file, scope, name)) {
    for (const text of project.annotationTexts(lookup.file, lookup.scope, lookup.name)) {
      const type = plainType(text);
      if (type === null) continue;
      found.push(classNamed(project, lookup.file, type));
    }
  }
  return single(found);
}

/** The element class of the iterable a `for` target walks, or nothing. */
function loopClass(project: Project, file: string, scope: string, name: string, line: number): ResolvedName | null {
  const loops: PyLoop[] = project.loopBindings(file, scope, name, line);
  if (loops.length === 0) return null;
  return single(
    loops.map((loop) =>
      elementClass(project, file, loop.scope, loop.iterable, loop.line, loop.role === "element" ? "iterate" : loop.role),
    ),
  );
}

/**
 * Where a type fact may be written for `dotted`: the enclosing scope, the class hierarchy for a
 * `self.<attr>`, and the module for a plain name.
 */
function typeLookups(
  project: Project,
  file: string,
  scope: string,
  dotted: string,
): Array<{ file: string; scope: string; name: string }> {
  const out = [{ file, scope, name: dotted }];
  if (dotted.startsWith("self.") || dotted.startsWith("cls.")) {
    const rest = dotted.slice(dotted.indexOf(".") + 1);
    const classQual = classOfScope(scope, project.declsOf(file));
    if (classQual) {
      for (const owner of project.classLineage(file, classQual)) {
        out.push({ file: owner.file, scope: owner.qualname, name: rest });
        for (const info of project.declsOf(owner.file).values()) {
          if (info.decl.kind === "class" || ownerScope(info.decl.qualname) !== owner.qualname) continue;
          out.push({ file: owner.file, scope: info.decl.qualname, name: dotted });
        }
      }
    }
    return out;
  }
  if (!dotted.includes(".")) out.push({ file, scope: "<module>", name: dotted });
  return out;
}

/**
 * The class the pytest fixture named `name` produces, read from its `return`/`yield` or its return
 * annotation. A fixture that returns another fixture's parameter follows the chain, three levels
 * deep at most. An overridden or parametrised fixture gives nothing, as before.
 */
function parameterProductClass(
  project: Project,
  file: string,
  scope: string,
  name: string,
  depth: number,
): ResolvedName | null {
  if (depth > 3) return null;
  const owner = project.declsOf(file).get(scope);
  if (!owner || owner.decl.kind === "class" || !owner.decl.params.includes(name)) return null;
  const hit = findFixture(project, file, name);
  if (hit === null || hit.kind !== "found") return null;
  const decl = project.decl(hit.file, hit.qualname)?.decl;
  if (!decl) return null;
  if (decl.returnAnnotation) {
    // The annotation is authoritative: it is read as written, and nothing is guessed when it
    // names a type the project does not declare.
    const text = plainType(decl.returnAnnotation);
    return text === null ? null : classNamed(project, hit.file, text);
  }
  const found: Array<ResolvedName | null> = [];
  for (const product of [...(decl.returns ?? []), ...(decl.yields ?? [])]) {
    const cls = classNamed(project, hit.file, product);
    if (cls) {
      found.push(cls);
      continue;
    }
    if (decl.params.includes(product)) {
      const inner = parameterProductClass(project, hit.file, hit.qualname, product, depth + 1);
      if (!inner) return null;
      found.push(inner);
      continue;
    }
    return null; // the fixture produces something this analysis cannot name
  }
  return single(found);
}

/** `BASE[INDEX].member(...)` where the container's element class is provable. */
function resolveSubscriptCall(project: Project, file: string, call: PyCall): ResolvedName | null {
  const via = call.viaSubscript;
  if (!via || via.members.length !== 1) return null;
  const element = elementClass(project, file, call.scope, via.base, call.line, "value");
  if (!element) return null;
  const member = findInHierarchy(project, element.file, element.qualname, via.members[0]!);
  return member ? { ...member, confidence: "inferred" } : null;
}

/** Readable text of a subscript receiver, for the `Can't prove` line. */
function subscriptText(call: PyCall): string {
  const via = call.viaSubscript!;
  return `${via.base}[…].${via.members.join(".")}`;
}

/** `name.member()` / `self.attr.member()` where the receiver's class comes from a type fact. */
function resolveTypedReceiver(
  project: Project,
  file: string,
  scope: string,
  callee: string,
  line: number,
): ResolvedName | null {
  const segments = callee.split(".");
  if (segments.length < 2) return null;
  const owner = valueClass(project, file, scope, segments.slice(0, -1).join("."), line);
  if (!owner) return null;
  const member = findInHierarchy(project, owner.file, owner.qualname, segments[segments.length - 1]!);
  return member ? { ...member, confidence: "inferred" } : null;
}

// ---------------------------------------------------------------------------
// pytest fixtures (CONTRACTS C6)
// ---------------------------------------------------------------------------

function fixtureLevels(project: Project, file: string): string[] {
  // A conftest is its own fixture level, so the walk must not list it twice: a duplicate looks
  // like an override and would turn every fixture-to-fixture reference into "Can't prove".
  const levels = new Set<string>([file]);
  let dir = dirOf(file);
  for (;;) {
    const conftest = dir === "" ? "conftest.py" : `${dir}/conftest.py`;
    if (project.index.get(conftest)) levels.add(conftest);
    if (dir === "") break;
    dir = dirOf(dir);
  }
  return [...levels];
}

function resolveFixtures(project: Project, candidates: FileRef[], emit: (edge: GraphEdge) => void): void {
  const queue: Array<{ file: string; qualname: string; line: number; params: string[] }> = [];

  for (const ref of candidates) {
    if (!isTestFile(ref.path)) continue;
    const facts = project.factsOf(ref.path);
    if (!facts || facts.error !== null) continue;
    for (const info of project.declsOf(ref.path).values()) {
      if (info.kind !== "test") continue;
      queue.push({ file: ref.path, qualname: info.decl.qualname, line: info.decl.line, params: info.decl.params });
    }
  }

  // `done` blocks re-processing, `queued` blocks re-enqueueing. A fixture that takes another
  // fixture has to reach the queue even though it was already recorded when it was first found.
  const done = new Set<string>();
  const queued = new Set<string>();
  while (queue.length > 0) {
    const test = queue.shift()!;
    const key = `${test.file}#${test.qualname}`;
    if (done.has(key)) continue;
    done.add(key);
    for (const param of test.params) {
      if (param === "self" || param === "cls" || param === "request") continue;
      const found = findFixture(project, test.file, param);
      if (found === null) continue;
      if (found.kind === "override") {
        project.addUnverified(test.file, test.line, `fixture override: ${param} is defined in ${found.places} places`);
        continue;
      }
      if (found.kind === "parametrised") {
        project.addUnverified(test.file, test.line, `parametrised fixture: ${param}`);
        continue;
      }
      emit({
        from: `${test.file}#${test.qualname}`,
        to: found.id,
        kind: "calls",
        confidence: "inferred",
        file: test.file,
        line: test.line,
      });
      if (!queued.has(found.id)) {
        queued.add(found.id);
        queue.push({ file: found.file, qualname: found.qualname, line: found.line, params: found.params });
      }
    }
  }
}

type FixtureHit =
  | { kind: "found"; id: NodeId; file: string; qualname: string; line: number; params: string[] }
  | { kind: "override"; places: number }
  | { kind: "parametrised" };

function findFixture(project: Project, file: string, name: string): FixtureHit | null {
  const levels = fixtureLevels(project, file);
  const hits: Array<{ file: string; qualname: string; line: number; params: string[]; decorator: string }> = [];
  for (const level of levels) {
    project.ensure(level);
    const facts = project.factsOf(level);
    if (!facts || facts.error !== null) continue;
    for (const decl of facts.decls) {
      if (decl.name !== name || decl.qualname.includes(".")) continue;
      if (!isFixtureDecl(decl)) continue;
      hits.push({ file: level, qualname: decl.qualname, line: decl.line, params: decl.params, decorator: fixtureDecorator(decl)! });
    }
  }
  if (hits.length === 0) return null;
  if (hits.length > 1) return { kind: "override", places: hits.length };
  const hit = hits[0]!;
  const decl = project.decl(hit.file, hit.qualname);
  const keywords = decl?.decl.decoratorKeywords[hit.decorator] ?? [];
  if (keywords.includes("params")) return { kind: "parametrised" };
  const info = project.decl(hit.file, hit.qualname);
  if (!info) return null;
  return { kind: "found", id: info.id, file: hit.file, qualname: hit.qualname, line: hit.line, params: hit.params };
}
