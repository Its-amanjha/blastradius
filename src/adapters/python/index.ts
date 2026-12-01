import type { Adapter, AdapterContext, FileDiff, FileRef } from "../../core/adapter.js";
import { createHash } from "node:crypto";
import type { Confidence, Graph, GraphEdge, GraphNode, NodeId, Unverified } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import { changedSymbolsFor } from "./changes.js";
import { degradedModuleGraph, degradedResolveUses, sortDegraded } from "./degraded.js";
import { collectEntries, readProjectMeta } from "./entries.js";
import { historicalSources, loadFacts, type PyImport } from "./facts.js";
import { dirOf, isConftest, isTestFile, ModuleIndex, type ModuleInfo } from "./modules.js";
import { Project } from "./project.js";
import { guessFromOtherFiles, makeTargets, resolveSymbols } from "./resolve.js";
import { resolvePython } from "./toolchain.js";

/**
 * Python adapter. All syntax comes from the stdlib helper `helpers/py/br_ast.py`,
 * one process per batch, cached per file hash. The analysed project is never imported or run.
 */

/** Module index + file refs remembered from the last `moduleGraph`, used by `resolveUses`. */
const projects = new WeakMap<AdapterContext, { index: ModuleIndex; refs: Map<string, FileRef> }>();
const resolutions = new WeakMap<AdapterContext, ReturnType<typeof resolvePython>>();
const warned = new WeakSet<AdapterContext>();

function interpreterFor(ctx?: AdapterContext) {
  if (!ctx) return resolvePython();
  const resolution = resolutions.get(ctx) ?? resolvePython(process.env, ctx.cache);
  resolutions.set(ctx, resolution);
  return resolution;
}
function warnDegraded(ctx: AdapterContext, why: string): void {
  if (warned.has(ctx)) return;
  warned.add(ctx);
  ctx.warn(`python: ${why} — falling back to line scanning (import edges inferred, calls name-match only)`);
}

/**
 * Files an import statement points at. `from . import a, b` and `from pkg import a, b` name
 * submodules, so each name resolves to its own file (namespace packages included); the imported
 * module itself is always a target as well.
 */
function importTargets(index: ModuleIndex, file: string, imp: PyImport): ModuleInfo[] {
  const pkg = index.packageParts(file).join(".");
  const owner = imp.module ?? pkg;
  const subs: ModuleInfo[] = [];
  for (const name of imp.names) {
    if (name.name === "*") continue;
    const sub = index.submodule(owner, name.name);
    if (sub) subs.push(sub);
  }
  const target = index.resolve(file, imp.module, imp.level);
  return target ? [target, ...subs.filter((sub) => sub.file !== target.file)] : subs;
}

function remember(ctx: AdapterContext, index: ModuleIndex, files: FileRef[]): void {
  const refs = projects.get(ctx)?.refs ?? new Map<string, FileRef>();
  for (const ref of files) refs.set(ref.path, ref);
  projects.set(ctx, { index, refs });
}

/**
 * Test files that can take a fixture from one of the candidate `conftest.py` files: everything at
 * or below that directory, since pytest resolves a fixture in the same or a parent directory.
 */
function conftestConsumers(candidates: FileRef[], refs: Map<string, FileRef>): FileRef[] {
  const seen = new Set(candidates.map((ref) => ref.path));
  const extra: FileRef[] = [];
  for (const ref of candidates) {
    if (!isConftest(ref.path)) continue;
    const dir = dirOf(ref.path);
    const prefix = dir === "" ? "" : `${dir}/`;
    for (const other of refs.values()) {
      if (seen.has(other.path) || !isTestFile(other.path)) continue;
      if (prefix !== "" && !other.path.startsWith(prefix)) continue;
      seen.add(other.path);
      extra.push(other);
    }
  }
  return extra;
}

export const pythonAdapter: Adapter = {
  id: "python",
  claims: (p) => p.endsWith(".py"),

  async capabilities(ctx) {
    const { toolchain, notes } = interpreterFor(ctx);
    if (!toolchain) {
      return {
        fidelity: "low",
        toolchain: null,
        available: false,
        degradedReason: `python unavailable: ${notes.join("; ")}. Install Python 3.9+ or set BLASTRADIUS_PYTHON.`,
      };
    }
    const store = toolchain.store ? ", Microsoft Store install" : "";
    return {
      fidelity: "medium",
      toolchain: `python ${toolchain.version} via '${toolchain.label}' (${toolchain.interpreter}${store})`,
      available: true,
      degradedReason: null,
    };
  },

  /** Cheap tier: file nodes + `imports` edges. One helper process for all cache misses. */
  async moduleGraph(files: FileRef[], ctx: AdapterContext): Promise<Graph> {
    const { toolchain } = interpreterFor(ctx);
    if (!toolchain) {
      warnDegraded(ctx, "python unavailable");
      return sortDegraded(degradedModuleGraph(files, ctx.root));
    }

    const index = ModuleIndex.build(files.map((f) => f.path));
    remember(ctx, index, files);
    const diffs = (ctx as AdapterContext & { diffs?: readonly FileDiff[] }).diffs ?? [];
    const loaded = loadFacts(toolchain, files, ctx, files.map((f) => f.path),
      ctx.historicalSources ?? historicalSources(diffs.filter(diff => diff.file.endsWith(".py"))));
    if (ctx.analysisBudget?.exhausted && !loaded.facts.size) return { nodes: [], edges: [], unverified: [] };
    if (files.length > 0 && !files.some(file => loaded.facts.has(file.path))) {
      warnDegraded(ctx, `analysis helper failed (${loaded.error ?? "no output"})`);
      return sortDegraded(degradedModuleGraph(files, ctx.root));
    }

    // Module edges depend on the import facts and file names. A body-only
    // edit can refresh its facts without resolving the same imports again.
    const inventory = files.map(file => {
      const facts = loaded.facts.get(file.path);
      return [file.path, facts && facts.error === null ? facts.imports : null];
    });
    const key = createHash("sha256").update(JSON.stringify(inventory)).digest("hex");
    const saved = ctx.cache?.get("python-modules@1", "workspace", key) as Graph | undefined;
    if (saved && Array.isArray(saved.nodes) && Array.isArray(saved.edges) && Array.isArray(saved.unverified)) return saved;

    const nodes: GraphNode[] = [];
    const edges = new Map<string, GraphEdge>();
    const unverified = new Map<string, Unverified>();

    for (const ref of files) {
      const info = index.get(ref.path);
      nodes.push({
        id: ref.path,
        kind: "file",
        name: info?.name ?? ref.path,
        language: "python",
        file: ref.path,
        line: 1,
        granularity: "file",
      });
      const facts = loaded.facts.get(ref.path);
      if (!facts || facts.error !== null) continue;
      for (const imp of facts.imports) {
        const targets = importTargets(index, ref.path, imp);
        if (targets.length === 0) {
          if (imp.level > 0) {
            const written = ".".repeat(imp.level) + (imp.module ?? "");
            unverified.set(`${ref.path}\u0000${imp.line}\u0000${written}`, {
              file: ref.path,
              line: imp.line,
              reason: `unresolved relative import (${written})`,
              language: "python",
            });
          }
          continue;
        }
        const confidence: Confidence = imp.scope === "module" ? "resolved" : "inferred";
        for (const target of targets) {
          if (target.file === ref.path) continue;
          const key = `${ref.path}\u0000${target.file}\u0000imports`;
          if (!edges.has(key)) {
            edges.set(key, {
              from: ref.path,
              to: target.file,
              kind: "imports",
              confidence,
              file: ref.path,
              line: imp.line,
            });
          }
        }
      }
    }

    const graph = {
      nodes: nodes.sort((a, b) => compareStrings(a.id, b.id)),
      edges: [...edges.values()].sort(
        (a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || a.line - b.line,
      ),
      unverified: [...unverified.values()].sort(
        (a, b) => compareStrings(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0),
      ),
    };
    if (!loaded.failed.length) ctx.cache?.set("python-modules@1", "workspace", key, graph);
    return graph;
  },

  /** Symbol tier: declarations, calls, inheritance, fixtures, entries for the candidate files. */
  async resolveUses(targets: NodeId[], candidates: FileRef[], ctx: AdapterContext): Promise<Graph> {
    const { toolchain } = interpreterFor(ctx);
    const targetSet = makeTargets(targets);
    if (!toolchain) {
      warnDegraded(ctx, "python unavailable");
      return sortDegraded(degradedResolveUses(candidates, ctx.root, targetSet));
    }

    const remembered = projects.get(ctx);
    const index = remembered?.index ?? ModuleIndex.build(candidates.map((f) => f.path));
    const refs = remembered?.refs ?? new Map(candidates.map((f) => [f.path, f] as const));
    remember(ctx, index, candidates);

    const project = new Project(index, refs, toolchain, ctx);
    // A `conftest.py` is wired to its tests by pytest, not by an import, so the tests that take
    // its fixtures are not importers of the changed file. Add them: a fixture change must select
    // the tests that take it.
    const scope = [...candidates, ...conftestConsumers(candidates, refs)];
    project.prepare(scope);

    // No targets means "everything" (e.g. `br map`). The edge filter stays off (empty ids), but
    // name-match guessing still needs names to look for: use every declared symbol.
    if (targets.length === 0) {
      const declared = scope.flatMap((f) => [...project.declsOf(f.path).keys()].map((q) => `${f.path}#${q}`));
      targetSet.byName = makeTargets(declared).byName;
    }

    resolveSymbols(project, scope, { targets: targetSet, fixtures: true });

    // Guesses come from files that do not import the target, i.e. outside the candidates.
    if (targets.length > 0) {
      const inCandidates = new Set(candidates.map((f) => f.path));
      const others = [...refs.values()].filter((f) => !inCandidates.has(f.path));
      if (others.length > 0) {
        project.prepare(others);
        guessFromOtherFiles(project, others, targetSet);
      }
    }
    collectEntries(project, candidates, readProjectMeta(ctx.root));
    return project.graph();
  },

  async changedSymbols(diffs, ctx) {
    const { toolchain } = interpreterFor(ctx);
    if (!toolchain) {
      warnDegraded(ctx, "python unavailable");
      return [];
    }
    try {
      return changedSymbolsFor(toolchain, diffs, ctx, projects.get(ctx)?.refs);
    } catch (err) {
      ctx.warn(`python: changedSymbols failed (${(err as Error).message})`);
      return [];
    }
  },

  async testSelector() {
    return {
      isTestFile,
      /** Runner commands land with the pytest runner work (M7). */
      plan: async () => [],
    };
  },
};
