import { excludesDispatch, hasInertConstruction, readonlyTable, registryDispatch } from "./registry-dispatch.js";
import { callerNames, mentions, mightMention } from "./caller-names.js";
import { Session } from "node:inspector";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import path from "node:path";
import ts from "typescript";
import { BudgetExceeded } from "../../core/budget.js";
import type { AdapterContext, FileDiff, FileRef } from "../../core/adapter.js";
import type { ChangedSymbol, EdgeKind, EntryInfo, Graph, GraphEdge, GraphNode } from "../../core/model.js";
import { isGraph, requestKey, semanticRefs, symbolNamespace, type CachedSymbols, type Inputs } from "./cached-state.js";
import { BarrelPlanner, ProjectionMismatch, requestedExports, type BarrelProjection } from "./barrels.js";
import type { Project } from "./projects.js";
import { Analysis, entry, extractFacts, sortGraph } from "./modules.js";
import { Declarations, claims, fileNode, language, lineOf, parse, relativeFile, unwrap, walk } from "./syntax.js";

const methods = new Set(["get", "post", "put", "patch", "delete", "all"]);
const nextMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

interface DispatchSite {
  /** Base method id the call resolved to. */
  base: string;
  /** Calling node, so a dispatch edge can start from it. */
  from: string;
  file: string;
  line: number;
}

interface FileUses {
  edges: GraphEdge[];
  nodes: Map<string, GraphNode>;
  entries: Map<string, EntryInfo>;
  unresolved: Array<{ name: string; line: number; from: GraphNode }>;
  /** Calls that resolved to a method declaration, before overrides are known. */
  dispatch: DispatchSite[];
}

const batchSize = 160;
const dependencyBudget = 420;
class SplitCompilation extends Error {}
const MiB = 1024 * 1024;
const sourceCacheBudget = 48 * MiB;

// TypeScript binds SourceFiles in place. Reuse them only within the same
// project, where implied module format and binder options are stable.
class CompilerSources {
  private readonly files = new Map<string, { source: ts.SourceFile; cost: number }>();
  private cost = 0;

  clear(): boolean {
    if (!this.files.size) return false;
    this.files.clear();
    this.cost = 0;
    return true;
  }

  get(key: string, load: () => ts.SourceFile | undefined): ts.SourceFile | undefined {
    const hit = this.files.get(key);
    if (hit) {
      this.files.delete(key);
      this.files.set(key, hit);
      return hit.source;
    }
    const source = load();
    if (!source) return;
    const count = (source as ts.SourceFile & { nodeCount?: number }).nodeCount;
    const cost = count === undefined ? source.text.length * 45 : count * 240 + source.text.length * 2;
    if (cost > sourceCacheBudget) return source;
    while (this.cost + cost > sourceCacheBudget) {
      const oldest = this.files.entries().next().value!;
      this.files.delete(oldest[0]);
      this.cost -= oldest[1].cost;
    }
    this.cost += cost;
    this.files.set(key, { source, cost });
    return source;
  }
}

// The compiler constructs a Program synchronously. Keep a local collector so
// large transient parser allocations need not survive until the next batch.
function compilerCollector(): (() => void) | undefined {
  const existing = (globalThis as { gc?: () => void }).gc;
  if (typeof existing === "function") return existing;
  try {
    setFlagsFromString("--expose-gc");
    return runInNewContext("gc") as () => void;
  } catch {
    return undefined;
  } finally {
    setFlagsFromString("--no-expose-gc");
  }
}

interface ProjectIndex {
  ambient: Set<string>;
  files: Map<string, FileUses>;
  publicEntries: Map<string, EntryInfo>;
}

export class Symbols {
  private readonly projects = new Map<Project, ProjectIndex>();
  private readonly scopedSources = new WeakMap<Project, CompilerSources>();
  private cachedResults?: Record<string, Graph>;
  private cachedInputs: Inputs = [];
  private dispatchChange?: ChangedSymbol;
  private readonly detailedFacts = new Map<string, ReturnType<typeof extractFacts>>();
  private readonly guessFiles = new Map<string, string[]>();
  private reverseImports?: Map<string, string[]>;
  private readonly importerCache = new Map<string, Set<string>>();
  private readonly valueNodes = new Map<ts.Symbol, GraphNode | undefined>();
  private readonly declarations = new Map<ts.SourceFile, Declarations>();

  private collector?: () => void;
  private collectorInitialized = false;

  private readonly barrels: BarrelPlanner;
  private bindings?: Set<string>;
  private localNames = new Map<string, Set<string>>();
  private names?: Set<string>;
  private restrictImports = false;
  private relevantModules?: ReadonlySet<string>;
  /** Identifier lookups for regression tests. Report output does not include this. */
  checkedIdentifiers = 0;

  constructor(private readonly analysis: Analysis) {
    this.barrels = new BarrelPlanner(analysis);
  }

  private get heapLimit(): number { return (this.names ? 740 : 300) * MiB; }

  private collectorForBatch() {
    let last = 0;
    return (limit = 220 * MiB) => {
      const used = getHeapStatistics().used_heap_size;
      if (used < limit || used < last + 64 * MiB) return used;
      if (!this.collectorInitialized) {
        this.collectorInitialized = true;
        this.collector = compilerCollector();
      }
      this.collector?.();
      last = getHeapStatistics().used_heap_size;
      return last;
    };
  }

  private compilerHost(project: Project, collect: (limit?: number) => number, splittable: boolean,
    projected: Map<string, BarrelProjection>, sources = new CompilerSources()): ts.CompilerHost {
    const { analysis } = this;
    const host = ts.createCompilerHost(project.options, true);
    const readSource = host.getSourceFile;
    let loaded = 0;
    return Object.assign(host, {
      getSourceFile: (...args: Parameters<ts.CompilerHost["getSourceFile"]>) => {
        if (++loaded % 8 === 0) {
          analysis.ctx.analysisBudget?.assertAvailable();
          if (collect(this.heapLimit - 35 * MiB) > this.heapLimit && splittable) throw new SplitCompilation();
        }
        const key = this.barrels.fsKey(args[0]);
        const view = projected.get(key);
        if (view) return ts.createSourceFile(args[0], view.text, args[1], true);
        if (args[3]) return readSource(...args);
        const options = args[1];
        const parseKey = typeof options === "number" ? String(options) :
          [options.languageVersion, options.impliedNodeFormat, options.jsDocParsingMode].join(":");
        // CompilerInputs captures immutable file content for this analysis.
        return sources.get(key + "\0" + parseKey, () => readSource(...args));
      },
      fileExists: analysis.host.fileExists,
      directoryExists: analysis.host.directoryExists,
      readFile: analysis.host.readFile,
      realpath: analysis.host.realpath,
      getDirectories: analysis.host.getDirectories,
      getCurrentDirectory: () => project.dir,
      jsDocParsingMode: ts.JSDocParsingMode.ParseForTypeInfo,
      resolveModuleNameLiterals: (literals: readonly ts.StringLiteralLike[], file: string,
        _redirected: ts.ResolvedProjectReference | undefined, _options: ts.CompilerOptions, source: ts.SourceFile) =>
        literals.map(literal => {
          if (this.restrictImports && this.bindings && !this.canImportTarget(literal, this.bindings)) return { resolvedModule: undefined };
          const result = analysis.projects.resolve(literal.text, file,
            ts.getModeForUsageLocation(source, literal, analysis.projects.forFile(file).options));
          const resolved = result.resolvedModule?.resolvedFileName;
          if (resolved && this.relevantModules) {
            const relative = relativeFile(analysis.ctx.root, resolved);
            if (!relative || !this.relevantModules.has(relative)) return { resolvedModule: undefined };
          }
          const view = resolved && projected.size && projected.get(this.barrels.fsKey(resolved));
          if (view) {
            const requested = requestedExports(literal);
            if (!requested || !requested.every(name => view.requested.has(name))) throw new ProjectionMismatch();
          }
          return result;
        }),
    } satisfies Partial<ts.CompilerHost>);
  }

  // Explicit bindings with unrelated spellings cannot resolve a plain target
  // declaration. Retain side-effect, namespace and unknown import forms.
  private canImportTarget(literal: ts.StringLiteralLike, names: ReadonlySet<string>): boolean {
    const parent = literal.parent;
    if (ts.isImportDeclaration(parent) && parent.importClause) {
      const { name, namedBindings } = parent.importClause;
      if (name && names.has(name.text)) return true;
      if (!namedBindings) return !name;
      if (!ts.isNamedImports(namedBindings)) return true;
      return namedBindings.elements.some(item => names.has(item.name.text) ||
        item.propertyName?.text !== "default" && names.has((item.propertyName ?? item.name).text));
    }
    if (ts.isExportDeclaration(parent) && parent.exportClause && ts.isNamedExports(parent.exportClause)) {
      return parent.exportClause.elements.some(item => names.has(item.name.text) ||
        item.propertyName?.text !== "default" && names.has((item.propertyName ?? item.name).text));
    }
    if (ts.isCallExpression(parent) && ts.isVariableDeclaration(parent.parent) &&
        ts.isObjectBindingPattern(parent.parent.name)) {
      const requested = requestedExports(literal);
      return !requested || requested.some(name => names.has(name));
    }
    return true;
  }

  private hasCandidateUse(file: FileRef, text: string, names: ReadonlySet<string>): boolean {
    const source = parse(file.path, text);
    if (source.statements.every(node => ts.isExportDeclaration(node) || ts.isEmptyStatement(node) ||
      ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression))) return false;

    const test = this.analysis.fileNodes.get(file.path)?.isTest;
    const visit = (node: ts.Node): true | undefined => {
      if (isMethod(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && names.has(node.name.text)) return true;
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) ||
          ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node) {
        const parent = node.parent;
        if (names.has(node.text) && !isDeclarationName(node) && !ts.isExportSpecifier(parent) &&
            (test || !ts.isImportSpecifier(parent) && !ts.isImportClause(parent) && !ts.isNamespaceImport(parent))) return true;
      }
      return ts.forEachChild(node, visit);
    };
    return !!visit(source);
  }

  async resolve(targets: string[], candidates: FileRef[], dispatchChange?: ChangedSymbol): Promise<Graph> {
    if (this.dispatchChange?.id !== dispatchChange?.id) this.projects.clear();
    this.dispatchChange = dispatchChange;
    const { cache, symbolKey, inputs, ctx } = this.analysis;
    const key = requestKey(targets, semanticRefs(cache, candidates), dispatchChange, (ctx as AdapterContext & { diffs?: FileDiff[] }).diffs?.[0]);
    if (!this.cachedResults) {
      const saved = cache.get(symbolNamespace, "workspace", symbolKey) as CachedSymbols | undefined;
      if (saved?.results && this.analysis.matches(saved.inputs)) {
        this.cachedResults = saved.results;
        this.cachedInputs = saved.inputs;
      } else {
        this.cachedResults = {};
      }
    }
    const hit = this.cachedResults[key];
    if (isGraph(hit)) return hit;

    const scoped = !ctx.allSymbols && candidates.length >= 4000 && targets.every(id => id.includes("#"));
    const members = scoped ? targets.filter(id => id.split("#")[1]?.includes(".")) : [];
    const mixed = members.length > 0 && members.length < targets.length;
    const plain = mixed ? targets.filter(id => !id.split("#")[1]?.includes(".")) : targets;
    let graph = await this.build(plain, candidates);
    // Typed member resolution needs the full dependency context. Keep that
    // context local to the member query when a hop also reaches plain names.
    if (mixed) {
      const second = await this.build(members, candidates);
      const nodes = new Map(graph.nodes.map(node => [node.id, node]));
      for (const node of second.nodes) {
        if (node.entry || !nodes.has(node.id)) nodes.set(node.id, node);
      }
      const sites = new Map([...graph.unverified, ...second.unverified].map(site =>
        [JSON.stringify([site.file, site.line, site.reason]), site]));
      graph = sortGraph({ nodes: [...nodes.values()], edges: [...graph.edges, ...second.edges], unverified: [...sites.values()] });
    }
    if (ctx.analysisBudget?.exhausted) return graph;
    // Keep recent frontier results bounded when one workspace is queried many ways.
    const keys = Object.keys(this.cachedResults);
    if (keys.length >= 8) delete this.cachedResults[keys[0]!];
    this.cachedResults[key] = graph;
    this.cachedInputs = inputs.snapshot(this.cachedInputs);
    cache.set(symbolNamespace, "workspace", symbolKey, {
      inputs: this.cachedInputs, results: this.cachedResults,
    } satisfies CachedSymbols);
    if (!ctx.cache) cache.save();
    return graph;
  }

  private async build(targets: string[], candidates: FileRef[]): Promise<Graph> {
    const { analysis } = this;
    const full = analysis.ctx.allSymbols === true;
    if (!full && !this.guessFiles.size) {
      for (const [file, facts] of analysis.facts) {
        for (const name of facts.guessCalls) {
          const matching = this.guessFiles.get(name) ?? [];
          matching.push(file);
          this.guessFiles.set(name, matching);
        }
      }
    }
    const targetSet = new Set(targets);
    const targetFiles = new Set(targets.map(id => id.split("#", 1)[0] ?? id));
    const scoped = !full && candidates.length >= 4000 && targets.every(id => id.includes("#"));
    this.names = undefined;
    this.bindings = undefined;
    this.localNames.clear();
    this.relevantModules = undefined;
    this.restrictImports = scoped && targets.every(id => !id.split("#")[1]?.includes("."));
    if (scoped) {
      this.projects.clear();
      const relevant = new Set(targetFiles);
      // For a small frontier, retain each source's reachable target spellings
      // so a common name on one branch cannot admit roots from another.
      const seeds = targets.length > 1 && targets.length <= 32 ? new Map<string, Set<string>>() : undefined;
      const bySource = new Map<string, Set<string>>();
      for (const id of targets) {
        const [file, qualified] = id.split("#", 2) as [string, string];
        const names = bySource.get(file) ?? new Set<string>();
        names.add(qualified.split(".").at(-1)!);
        bySource.set(file, names);
      }
      for (const [source, names] of bySource) {
        for (const importer of this.importers(source)) {
          relevant.add(importer);
          if (!seeds) continue;
          const local = seeds.get(importer) ?? new Set<string>();
          for (const name of names) local.add(name);
          seeds.set(importer, local);
        }
      }
      if (this.restrictImports) this.relevantModules = relevant;
      const { names, bindings, locals } = callerNames(analysis, relevant, targets, file => this.reverseImports?.get(file) ?? [], seeds);
      this.names = names;
      this.bindings = bindings;
      this.localNames = locals;
      const possible = candidates.filter(file => targetFiles.has(file.path) ||
        relevant.has(file.path) && mightMention(analysis.facts.get(file.path)?.spellings, locals.get(file.path) ?? names));
      const screened: FileRef[] = [];
      const budget = analysis.ctx.analysisBudget;
      for (let offset = 0; offset < possible.length; offset += 64) {
        if (budget && !budget.checkpoint()) {
          budget.omit(possible.slice(offset).map(ref => ref.path));
          break;
        }
        const batch = possible.slice(offset, offset + 64);
        await analysis.inputs.prefetchSources(batch.map(file => file.abs));
        for (const file of batch) {
          if (targetFiles.has(file.path)) {
            screened.push(file);
            continue;
          }
          const text = analysis.inputs.readSource(file.abs);
          const spellings = locals.get(file.path) ?? names;
          if (text !== undefined && mentions(text, spellings) && this.hasCandidateUse(file, text, spellings)) screened.push(file);
        }
      }
      candidates = screened;
    }
    const provided = new Map(candidates.map(file => [file.path, file]));
    const guessed = new Map<string, string[]>();
    // An unbound bare name cannot identify a member without a receiver.
    const guessTargets = scoped ? targets.filter(id => !id.split("#")[1]?.includes(".")) : targets;
    for (const id of guessTargets) {
      const hash = id.indexOf("#");
      if (hash < 0) continue;
      const name = id.slice(hash + 1).split(".").at(-1)!;
      const matchingFiles = this.guessFiles.get(name);
      if (!matchingFiles) continue;
      const source = id.slice(0, hash);
      // A call in an importing file has import context and cannot be a name-only guess.
      if (matchingFiles.length === 1 && matchingFiles[0] === source) continue;
      const reached = this.importers(source);
      for (const file of matchingFiles) {
        if (reached.has(file)) continue;
        const ids = guessed.get(file) ?? [];
        ids.push(id);
        guessed.set(file, ids);
      }
    }

    if (scoped && guessTargets.length) {
      const namesToGuess = new Map<string, { ids: string[]; call: RegExp }>();
      for (const id of guessTargets) {
        const name = id.split("#")[1]?.split(".").at(-1);
        if (!name) continue;
        const prior = namesToGuess.get(name);
        if (prior) prior.ids.push(id);
        else {
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, char => "\\" + char);
          namesToGuess.set(name, { ids: [id], call: new RegExp("(^|[^.\\w$])" + escaped + "\\s*\\(") });
        }
      }
      const pending: FileRef[] = [];
      for (const [file, facts] of analysis.facts) {
        if (!facts.shallow || provided.has(file) || !mightMention(facts.spellings, namesToGuess.keys(), true)) continue;
        const ref = analysis.files.get(file);
        if (ref) pending.push(ref);
      }
      const budget = analysis.ctx.analysisBudget;
      for (let offset = 0; offset < pending.length; offset += 64) {
        if (budget && !budget.checkpoint()) {
          budget.omit(pending.slice(offset).map(file => file.path));
          break;
        }
        const batch = pending.slice(offset, offset + 64);
        await analysis.inputs.prefetchSources(batch.map(file => file.abs));
        for (const ref of batch) {
          const text = analysis.inputs.readSource(ref.abs);
          if (!text) continue;
          const plausible = new Set<string>();
          for (const [name, { call }] of namesToGuess) if (call.test(text)) plausible.add(name);
          if (!plausible.size) continue;
          for (const name of unboundCalls(parse(ref.path, text), plausible)) {
            for (const id of namesToGuess.get(name)!.ids) {
              if (this.importers(id.split("#", 1)[0]!).has(ref.path)) continue;
              const list = guessed.get(ref.path) ?? [];
              list.push(id);
              guessed.set(ref.path, list);
            }
          }
        }
      }
    }
    const files = new Map(provided);
    for (const file of guessed.keys()) {
      const ref = analysis.files.get(file);
      if (ref) files.set(file, ref);
    }
    const root = analysis.ctx.root;
    const groups = new Map<Project, Set<string>>();
    for (const file of [...files.keys(), ...targetFiles]) {
      if (!claims(file)) continue;
      const project = analysis.projects.forFile(path.join(root, file));
      const roots = groups.get(project) ?? new Set<string>();
      roots.add(file);
      groups.set(project, roots);
    }
    const entries = new Map<string, EntryInfo>();
    for (const [project, roots] of groups) {
      let indexed = this.projects.get(project);
      if (!indexed || [...roots].some(file => !indexed!.files.has(file))) {
        const all = new Set([...indexed?.files.keys() ?? [], ...roots]);
        indexed = await this.indexProject(project, all, indexed);
        this.projects.set(project, indexed);
      }
      for (const [id, point] of indexed.publicEntries) entries.set(id, point);
    }
    // A queried method may override a base that lives in a file the candidate set never
    // contains. Index those declaring files so the base's callers become visible.
    const outside = new Set<string>();
    for (const base of this.overrideMap().keys()) {
      const file = base.slice(0, base.indexOf("#"));
      if (!file || files.has(file) || !this.isOverriddenByTarget(base, targetSet)) continue;
      const ref = analysis.files.get(file);
      if (ref) outside.add(file);
    }
    if (outside.size) {
      const more = new Map<Project, Set<string>>();
      for (const file of outside) {
        if (!claims(file)) continue;
        const project = analysis.projects.forFile(path.join(root, file));
        const roots = more.get(project) ?? new Set<string>();
        roots.add(file);
        more.set(project, roots);
      }
      for (const [project, roots] of more) {
        const prior = this.projects.get(project);
        const all = new Set([...prior?.files.keys() ?? [], ...roots]);
        this.projects.set(project, await this.indexProject(project, all, prior));
      }
      for (const file of outside) {
        const ref = analysis.files.get(file);
        if (ref) files.set(file, ref);
      }
    }
    const overrides = this.overrideMap();
    const basesOf = new Map<string, Array<{ base: string; file: string; line: number }>>();
    for (const [base, list] of overrides) {
      for (const item of list) {
        const bases = basesOf.get(item.override) ?? [];
        bases.push({ base, file: item.file, line: item.line });
        basesOf.set(item.override, bases);
      }
    }
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();
    const add = (edge: GraphEdge, indexed: FileUses): void => {
      const key = JSON.stringify([edge.from, edge.to, edge.kind, edge.confidence]);
      if (!edges.has(key) || edges.get(key)!.line > edge.line) edges.set(key, edge);
      for (const id of [edge.from, edge.to]) {
        const node = indexed.nodes.get(id);
        if (node) nodes.set(id, node);
      }
    };

    const indexOf = (file: string) =>
      this.projects.get(analysis.projects.forFile(path.join(root, file)))?.files.get(file);
    const fullNames = new Map<string, GraphNode[]>();
    if (full) {
      for (const file of files.keys()) for (const node of indexOf(file)?.nodes.values() ?? []) {
        if (nodes.has(node.id) || node.file !== file) continue;
        nodes.set(node.id, node);
        if (!node.id.includes("#")) continue;
        const list = fullNames.get(node.name) ?? [];
        list.push(node);
        fullNames.set(node.name, list);
      }
    }
    for (const file of [...new Set([...files.keys(), ...targetFiles])].sort()) {
      const indexed = indexOf(file);
      if (!indexed) continue;
      if (provided.has(file)) {
        for (const [id, point] of indexed.entries) entries.set(id, point);
      }
      if (provided.has(file) || targetFiles.has(file)) {
        for (const edge of indexed.edges) if (full || targetSet.has(edge.to)) add(edge, indexed);
      }
      // A virtual call may dispatch to any override of the method it named.
      for (const site of indexed.dispatch) {
        for (const item of overrides.get(site.base) ?? []) {
          if ((!full && !targetSet.has(item.override)) || item.override === site.from) continue;
          add({ from: site.from, to: item.override, kind: "calls", confidence: "inferred",
            file: site.file, line: site.line }, indexed);
        }
      }
      if (full) for (const { name, from, line } of indexed.unresolved) {
        for (const target of fullNames.get(name) ?? []) {
          if (target.file === file || this.importers(target.file).has(file)) continue;
          add({ from: from.id, to: target.id, kind: "calls", confidence: "name-match", file, line }, indexed);
        }
      }
      for (const id of guessed.get(file) ?? []) {
        const name = id.slice(id.indexOf("#") + 1).split(".").at(-1);
        // File extraction indexes only identifier calls. The checker rejects shadowed calls.
        for (const { name: called, from, line } of indexed.unresolved) {
          if (called !== name) continue;
          nodes.set(from.id, from);
          add({ from: from.id, to: id, kind: "calls", confidence: "name-match", file,
            line }, indexed);
        }
      }
    }
    for (const file of targetFiles) {
      const indexed = this.projects.get(analysis.projects.forFile(path.join(root, file)))?.files.get(file);
      if (!indexed) continue;
      for (const [id, node] of indexed.nodes) {
        if (targetSet.has(id) && !nodes.has(id)) nodes.set(id, node);
      }
    }
    for (const [id, point] of entries) {
      const node = nodes.get(id);
      if (node) nodes.set(id, { ...node, entry: point, kind: point.kind === "route" &&
        point.file === node.file && point.line === node.line ? "route" : node.kind });
    }
    const unverified = candidates.flatMap(file => (this.detailedFacts.get(file.path) ?? analysis.facts.get(file.path))?.unverified ?? []);
    // A call through a base type cannot pick an override when several exist; say so instead
    // of silently reporting an empty "Can't prove" list.
    const sites = new Set(unverified.map(site => JSON.stringify([site.file, site.line, site.reason])));
    const announced = new Set<string>();
    const named = this.overrideNameCounts();
    const ambiguous = (base: string): boolean => {
      const qualname = base.slice(base.indexOf("#") + 1);
      const dot = qualname.lastIndexOf(".");
      if (dot < 0) return false;
      return (named.get(qualname.slice(0, dot) + "." + qualname.slice(dot + 1)) ?? 0) > 1;
    };
    const report = (site: { base: string; file: string; line: number }): void => {
      const reason = `dispatch through base class ${site.base.slice(site.base.indexOf("#") + 1)}`;
      const key = JSON.stringify([site.file, site.line, reason]);
      announced.add(site.base);
      if (sites.has(key)) return;
      sites.add(key);
      unverified.push({ file: site.file, line: site.line, reason, language });
    };
    for (const file of provided.keys()) {
      for (const site of indexOf(file)?.dispatch ?? []) {
        if (!ambiguous(site.base)) continue;
        report({ base: site.base, file: site.file, line: site.line });
      }
    }
    // The dispatch sits in a file the run never listed; report it at the changed override.
    for (const id of full ? nodes.keys() : targetSet) {
      for (const item of basesOf.get(id) ?? []) {
        if (!ambiguous(item.base) || announced.has(item.base)) continue;
        report({ base: item.base, file: item.file, line: item.line });
      }
    }
    return sortGraph({ nodes: [...nodes.values()], edges: [...edges.values()], unverified });
  }

  /** Override edges by base method id, across every indexed file. */
  private overrideMap(): Map<string, Array<{ override: string; file: string; line: number }>> {
    const map = new Map<string, Array<{ override: string; file: string; line: number }>>();
    for (const index of this.projects.values()) {
      for (const uses of index.files.values()) {
        for (const edge of uses.edges) {
          if (edge.kind !== "extends" && edge.kind !== "implements") continue;
          if (uses.nodes.get(edge.from)?.kind !== "method" || uses.nodes.get(edge.to)?.kind !== "method") continue;
          const list = map.get(edge.from) ?? [];
          list.push({ override: edge.to, file: edge.file, line: edge.line });
          map.set(edge.from, list);
        }
      }
    }
    return map;
  }

  /** How many classes in the project declare each `Base.method` override shape. */
  private overrideNameCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [file, shallow] of this.analysis.facts) {
      const facts = this.detailedFacts.get(file) ?? shallow;
      for (const shape of facts.classes ?? []) {
        for (const base of shape.bases) {
          for (const method of shape.methods) {
            const key = base + "." + method;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
      }
    }
    return counts;
  }

  private isOverriddenByTarget(base: string, targets: ReadonlySet<string>): boolean {
    for (const index of this.projects.values()) {
      for (const uses of index.files.values()) {
        for (const edge of uses.edges) {
          if (edge.from === base && targets.has(edge.to)) return true;
        }
      }
    }
    return false;
  }

  private async indexProject(project: Project, roots: ReadonlySet<string>, prior?: ProjectIndex): Promise<ProjectIndex> {
    const ambient = this.ambientInputs(roots);
    const canReuse = prior && ambient.size === prior.ambient.size && [...ambient].every(file => prior.ambient.has(file));
    const files = canReuse ? prior.files : new Map<string, FileUses>();
    const publicEntries = canReuse ? prior.publicEntries : new Map<string, EntryInfo>();
    const pending = [...roots].filter(file => !files.has(file));
    const sources = (this.names && this.scopedSources.get(project)) || new CompilerSources();
    if (this.names) this.scopedSources.set(project, sources);
    const batches: string[][] = [];
    let ordinary: string[] = [];
    for (const file of pending) {
      // A wide barrel used as a compiler root needs its complete export
      // surface. Isolate it before it splits batches of ordinary consumers.
      const wideRoot = (this.analysis.dependencies.get(file)?.length ?? 0) >= 64;
      if (wideRoot || ordinary.length === batchSize) {
        if (ordinary.length) batches.push(ordinary);
        ordinary = [];
      }
      if (wideRoot) batches.push([file]);
      else ordinary.push(file);
    }
    if (ordinary.length) batches.push(ordinary);
    const budget = this.analysis.ctx.analysisBudget;
    for (let index = 0; index < batches.length; index++) {
      const batch = batches[index]!;
      try {
        budget?.assertAvailable();
        const roots = new Set([...ambient, ...batch]);
        const projected = this.barrels.project(roots);
        if (!this.restrictImports && batch.length > (this.names ? 24 : 1) && this.exceedsDependencyBudget(roots, projected)) throw new SplitCompilation();
        if (!this.names && batch.length === 1 && (this.analysis.dependencies.get(batch[0]!)?.length ?? 0) >= 64 &&
          getHeapStatistics().used_heap_size > 180 * MiB) {
          // A complete wide export surface is unlikely to fit in the source
          // cache. Make room before it loads alongside the existing entries.
          sources.clear();
          await this.collectReleasedCompilerMemory(sources, 180 * MiB);
        }
        let indexed: Pick<ProjectIndex, "files" | "publicEntries">;
        try {
          indexed = this.indexBatch(project, roots, batch, projected, sources);
        } catch (error) {
          if (!(error instanceof ProjectionMismatch)) throw error;
          if (batch.length > 1 && this.exceedsDependencyBudget(roots, new Map())) throw new SplitCompilation();
          await this.collectReleasedCompilerMemory(sources, this.names ? 590 * MiB : undefined);
          indexed = this.indexBatch(project, roots, batch, new Map(), sources);
        }
        for (const [file, uses] of indexed.files) files.set(file, uses);
        for (const [id, entry] of indexed.publicEntries) publicEntries.set(id, entry);
      } catch (error) {
        if (error instanceof BudgetExceeded || error instanceof ts.OperationCanceledException) {
          budget?.omit(batches.slice(index).flat());
          break;
        }
        if (!(error instanceof SplitCompilation) || batch.length === 1) throw error;
        const half = Math.ceil(batch.length / 2);
        batches.splice(index, 1, batch.slice(0, half), batch.slice(half));
        index--;
      }
      await this.collectReleasedCompilerMemory(sources, this.names ? 590 * MiB : undefined);
    }
    return { files, publicEntries, ambient };
  }

  private exceedsDependencyBudget(roots: Set<string>, projected: Map<string, BarrelProjection>): boolean {
    const seen = new Set(roots);
    for (const file of seen) {
      const deps = this.analysis.dependencies.get(file);
      if (!deps?.length) continue;
      const view = projected.size ? projected.get(this.barrels.fsKey(path.join(this.analysis.ctx.root, file))) : undefined;
      for (const dep of deps) {
        if (!view?.excluded.has(dep)) seen.add(dep);
      }
      if (seen.size > dependencyBudget) return true;
    }
    return false;
  }

  // Preserve shared script bindings and module augmentations when independent
  // module roots are checked in separate Programs.
  private ambientInputs(roots: ReadonlySet<string>): Set<string> {
    const seen = new Set(roots);
    const ambient = new Set<string>();
    const { analysis } = this;
    for (const file of seen) {
      const facts = analysis.facts.get(file);
      const options = analysis.projects.forFile(file).options;
      const ref = this.restrictImports && facts?.script ? analysis.files.get(file) : undefined;
      const commonJs = ref && /\b(?:require\s*\(|module\.exports\b)/.test(analysis.inputs.readSource(ref.abs) ?? "");
      if (facts?.augmentation || facts?.script && !commonJs && options.moduleDetection !== ts.ModuleDetectionKind.Force) {
        ambient.add(file);
      }
      for (const dep of analysis.dependencies.get(file) ?? []) {
        if (!this.relevantModules || this.relevantModules.has(dep) || analysis.facts.get(dep)?.augmentation) seen.add(dep);
      }
    }
    return ambient;
  }

  private indexBatch(project: Project, roots: ReadonlySet<string>, batch: string[], projected: Map<string, BarrelProjection>,
    sources: CompilerSources):
    Pick<ProjectIndex, "files" | "publicEntries"> {
    const { root } = this.analysis.ctx;
    const collect = this.collectorForBatch();
    const program = ts.createProgram({
      rootNames: [...roots].map(file => path.join(root, file)),
      options: project.options,
      host: this.compilerHost(project, collect, batch.length > 1, projected, sources),
    });
    if (collect(this.heapLimit - 35 * MiB) > this.heapLimit && batch.length > 1) throw new SplitCompilation();
    const checker = program.getTypeChecker();
    collect(this.heapLimit - 20 * MiB);
    const files = new Map<string, FileUses>();
    try {
      const budget = this.analysis.ctx.analysisBudget;
      const token: ts.CancellationToken = {
        isCancellationRequested: () => !!budget && !budget.checkpoint(),
        throwIfCancellationRequested: () => {
          if (budget && !budget.checkpoint()) throw new ts.OperationCanceledException();
        },
      };
      const publicEntries = checker.runWithCancellationToken(token, () => this.publicEntries(program, checker, projected));
      for (const file of batch) {
        this.analysis.ctx.analysisBudget?.assertAvailable();
        collect(this.heapLimit - 20 * MiB);
        const source = program.getSourceFile(path.join(root, file));
        files.set(file, source ? checker.runWithCancellationToken(token, () => this.index(source, file, checker)) : {
          nodes: new Map(), edges: [], entries: new Map(), unresolved: [], dispatch: [],
        });
      }
      return { files, publicEntries };
    } finally {
      // The indexes retained across hops contain only plain graph data.
      this.declarations.clear();
      this.valueNodes.clear();
    }
  }

  private async collectReleasedCompilerMemory(sources: CompilerSources, minimum = 240 * MiB): Promise<void> {
    if (getHeapStatistics().used_heap_size < minimum) return;
    const session = new Session();
    try {
      session.connect();
      await new Promise<void>(resolve => session.post("HeapProfiler.collectGarbage", () => resolve()));
      // Bound compiler-owned objects can cost more than the syntax estimate.
      // Drop the cache when retained state crowds out the next Program.
      if (getHeapStatistics().used_heap_size > minimum - 40 * MiB && sources.clear()) {
        await new Promise<void>(resolve => session.post("HeapProfiler.collectGarbage", () => resolve()));
      }
    } catch {
      // Collection only controls when the unreachable compiler objects are freed.
    } finally {
      session.disconnect();
    }
  }

  private importers(file: string): Set<string> {
    const cached = this.importerCache.get(file);
    if (cached) return cached;
    const reached = new Set([file]);
    const reverse = this.reverseImports ??= this.buildReverseImports();
    for (const id of reached) {
      for (const importer of reverse.get(id) ?? []) reached.add(importer);
    }
    if (this.importerCache.size >= 32) this.importerCache.delete(this.importerCache.keys().next().value!);
    this.importerCache.set(file, reached);
    return reached;
  }

  private buildReverseImports(): Map<string, string[]> {
    const reverse = new Map<string, string[]>();
    for (const [source, deps] of this.analysis.dependencies) {
      for (const dep of deps) {
        const users = reverse.get(dep) ?? [];
        users.push(source);
        reverse.set(dep, users);
      }
    }
    return reverse;
  }

  private decls(source: ts.SourceFile, file: string): Declarations {
    let decls = this.declarations.get(source);
    if (!decls) {
      decls = new Declarations(source, file, false);
      this.declarations.set(source, decls);
    }
    return decls;
  }

  private target(checker: ts.TypeChecker, symbol: ts.Symbol | undefined): GraphNode | undefined {
    if (!symbol) return undefined;
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    if (this.valueNodes.has(symbol)) return this.valueNodes.get(symbol);
    const node = this.declaredNode(checker, symbol);
    this.valueNodes.set(symbol, node);
    return node;
  }

  private declaredNode(checker: ts.TypeChecker, symbol: ts.Symbol): GraphNode | undefined {
    for (const declaration of [symbol.valueDeclaration, ...(symbol.declarations ?? [])]) {
      if (!declaration) continue;
      const source = declaration.getSourceFile();
      if (!source) continue;
      const file = relativeFile(this.analysis.ctx.root, source.fileName);
      if (!file || !claims(file) || this.analysis.ctx.allSymbols && !this.analysis.files.has(file)) continue;
      const decls = this.decls(source, file);
      const found = decls.get(declaration);
      if (found) return found.node;
      if (ts.isShorthandPropertyAssignment(declaration)) {
        const value = checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration;
        const local = value && value.getSourceFile() === source && decls.get(value);
        if (local) return local.node;
      }
      if (ts.isExportAssignment(declaration)) {
        const actual = checker.getSymbolAtLocation(declaration.expression);
        if (actual && actual !== symbol) {
          // Only follow a concrete declaration here to avoid recursive export aliases.
          const value = actual.valueDeclaration;
          if (value?.getSourceFile() === source) return decls.get(value)?.node;
        }
      }
      // `export const Alias = Real;` is a re-export in all but syntax: a use of `Alias` is a use of
      // `Real`, so the alias must not swallow the reference. Follow one level, to a concrete
      // declaration in an analysed file, and never back to the alias itself.
      if (ts.isVariableDeclaration(declaration) && declaration.initializer &&
        (ts.isIdentifier(declaration.initializer) || ts.isPropertyAccessExpression(declaration.initializer))) {
        const alias = checker.getSymbolAtLocation(declaration.initializer);
        const target = alias && alias.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(alias) : alias;
        const value = target && target !== symbol ? target.valueDeclaration : undefined;
        const valueFile = value && relativeFile(this.analysis.ctx.root, value.getSourceFile().fileName);
        if (value && valueFile && claims(valueFile)) return this.decls(value.getSourceFile(), valueFile).get(value)?.node;
      }
    }
    return undefined;
  }

  private index(source: ts.SourceFile, file: string, checker: ts.TypeChecker): FileUses {
    const decls = this.decls(source, file);
    const owner = this.analysis.fileNodes.get(file) ?? fileNode(file);
    const indexed: FileUses = { nodes: new Map([[file, owner]]), edges: [], entries: new Map(),
      unresolved: [], dispatch: [] };
    this.nextEntries(source, file, checker, indexed.entries);
    const facts = this.analysis.facts.get(file) ?? extractFacts(file, source.text, source);
    if (!this.analysis.facts.has(file)) this.analysis.facts.set(file, facts);
    const names = this.localNames.get(file) ?? this.names;
    const called = new Set(facts.shallow ? names : facts.called);
    if (facts.shallow && !this.detailedFacts.has(file) && /\b(?:import|require)\s*\(|\[/.test(source.text)) {
      this.detailedFacts.set(file, extractFacts(file, source.text, source));
    }
    const routes = new Map<ts.Node, GraphNode>();
    const excludedCalls = new Set<string>();
    const otherUses = new Set<string>();
    const dispatchGuards = new Map<string, ReturnType<typeof registryDispatch>>();
    const add = (from: GraphNode, to: GraphNode, kind: EdgeKind, confidence: GraphEdge["confidence"],
      site: ts.Node): void => {
      if (from.id === to.id) return;
      // A file is the owner of its own exported symbols, never a dependent of them. Such an edge
      // (typically `export const Alias = Real`, whose reference is not enclosed by a tracked
      // declaration) let a symbol change fall back to file granularity: the symbol reached its
      // own file node, every file importing that file became a dependent, and where that file was
      // re-exported by a barrel, every consumer of the package followed. A barrel is a transport:
      // the names it passes on resolve to the declaration that owns them (see `declaredNode`), so
      // its consumers are reached through the real symbol, not through "imports the barrel file".
      if (from.id === file && to.file === file && (to.exported || exportsCommonJsValue(site))) return;
      indexed.nodes.set(from.id, from);
      indexed.nodes.set(to.id, to);
      indexed.edges.push({ from: from.id, to: to.id, kind, confidence, file,
        line: lineOf(source, site.getStart(source)) });
    };
    let visited = 0;
    walk(source, node => {
      if (++visited % 128 === 0) this.analysis.ctx.analysisBudget?.assertAvailable();
      const decl = decls.get(node);
      if (decl) {
        indexed.nodes.set(decl.node.id, decl.node);
        if (isMethod(node) && (ts.isClassDeclaration(node.parent) || ts.isClassExpression(node.parent))) {
          const classDecl = decls.get(node.parent);
          // A changed method is also a change to its class, so instantiation sites are reached.
          if (classDecl?.node.kind === "class") add(classDecl.node, decl.node, "references", "inferred", node);
          if (!names || names.has(decl.node.name)) this.overrideEdges(decl.node, node, node.name, checker, add);
        }
      }
      if (ts.isCallExpression(node)) {
        const route = this.route(node, checker);
        if (route) {
          routes.set(route.handler, route.target);
          const from = decls.enclosing(node)?.node;
          const loc = lineOf(source, node.getStart(source));
          const routeNode: GraphNode = { id: "route:" + route.label, name: route.label, file, line: loc,
            kind: "route", granularity: "symbol", language };
          const point = entry("route", route.label, file, loc);
          indexed.entries.set(route.target.id, point);
          add(routeNode, route.target, "calls", "inferred", node);
          if (from) add(from, route.target, "references", "inferred", node);
        }
      }
      if (!ts.isIdentifier(node) && !ts.isPrivateIdentifier(node) &&
        !(ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent) &&
          node.parent.argumentExpression === node)) return;
      if (isDeclarationName(node) || ts.isJsxClosingElement(node.parent) ||
        ts.isPropertyAccessExpression(node.parent) && node.parent.name !== node &&
        ts.isJsxClosingElement(node.parent.parent)) return;
      if (names && !names.has(node.text)) return;
      const from = owner.isTest ? owner : decls.enclosing(node)?.node ?? owner;
      const importName = ts.isImportSpecifier(node.parent) || ts.isImportClause(node.parent) ||
        ts.isNamespaceImport(node.parent);
      if (importName && !owner.isTest) return;
      if (ts.isExportSpecifier(node.parent)) {
        if (owner.isTest && this.dispatchChange) {
          const target = this.target(checker, checker.getExportSpecifierLocalTargetSymbol(node.parent));
          if (target) otherUses.add(target.id);
        }
        return;
      }
      const use = useSite(node);
      if (routes.has(use.expression)) return;
      const kind = use.kind;
      this.checkedIdentifiers++;
      const symbolAt = ts.isShorthandPropertyAssignment(node.parent) ?
        checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const to = this.target(checker, symbolAt);
      if (to) {
        if (owner.isTest && from.file !== to.file && this.dispatchChange && to.kind === "function" && !importName) {
          if (!dispatchGuards.has(to.id)) {
            const declared = symbolAt && symbolAt.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbolAt) : symbolAt;
            const fn = declared?.valueDeclaration;
            dispatchGuards.set(to.id, fn && ts.isFunctionDeclaration(fn) ? this.dispatchGuard(checker, fn) : undefined);
          }
          const guard = dispatchGuards.get(to.id);
          if (guard && ts.isCallExpression(use.expression.parent) && use.expression.parent.expression === use.expression &&
              excludesDispatch(guard, use.expression.parent)) excludedCalls.add(to.id);
          else otherUses.add(to.id);
        }
        add(from, to, owner.isTest && from.file !== to.file ? "tests" : kind, "resolved", node);
        // A method value passed on (this.set, this.validate) is called later, so its
        // reference site can dispatch to an override just like a direct call.
        if ((kind === "calls" || kind === "references") && to.kind === "method") {
          indexed.dispatch.push({ base: to.id, from: from.id, file,
            line: lineOf(source, node.getStart(source)) });
        }
      } else if (!symbolAt && kind === "calls" && ts.isIdentifier(node) && called.has(node.text) &&
        use.expression === node) {
        indexed.unresolved.push({ name: node.text, line: lineOf(source, node.getStart(source)), from });
      }
    });
    if (excludedCalls.size) indexed.edges = indexed.edges.filter(edge =>
      !excludedCalls.has(edge.to) || otherUses.has(edge.to));
    return indexed;
  }

  private dispatchGuard(checker: ts.TypeChecker, fn: ts.FunctionDeclaration): ReturnType<typeof registryDispatch> {
    const change = this.dispatchChange!;
    const file = relativeFile(this.analysis.ctx.root, fn.getSourceFile().fileName);
    if (!file || file === change.file || !this.importers(change.file).has(file)) return;
    const affected = this.importers(change.file);
    const diff = (this.analysis.ctx as AdapterContext & { diffs?: FileDiff[] }).diffs?.[0];
    const previous = diff?.oldText && new Declarations(parse(change.file, diff.oldText), change.file).all()
      .find(decl => decl.node.id === change.id)?.ast;
    const oldHunks: Array<[number, number]> = diff?.hunks.filter(hunk => hunk.oldLines > 0)
      .map(hunk => [hunk.oldStart, hunk.oldStart + hunk.oldLines - 1]) ?? [];
    return registryDispatch(checker, fn, construct => {
      const target = this.target(checker, checker.getSymbolAtLocation(construct.expression));
      if (target?.kind !== "class") return;
      if (!affected.has(target.file)) return false;
      return hasInertConstruction(checker, construct) ? true : undefined;
    }, registry => {
      const registryFile = relativeFile(this.analysis.ctx.root, registry.getSourceFile().fileName);
      if (!registryFile || registryFile === file || !ts.isIdentifier(registry.name) ||
          !affected.has(registryFile)) return false;
      const otherDependencies = this.analysis.dependencies.get(file) ?? [];
      if (otherDependencies.some(dependency => dependency !== registryFile && affected.has(dependency))) return false;
      const name = registry.name.text;
      for (const user of this.importers(registryFile)) {
        if (user === registryFile || user === file) continue;
        const ref = this.analysis.files.get(user);
        const text = ref && this.analysis.inputs.readSource(ref.abs);
        if (text === undefined || text.includes(name)) return false;
      }
      return true;
    }, table => {
      const source = table.getSourceFile();
      const tableFile = relativeFile(this.analysis.ctx.root, source.fileName);
      if (!tableFile || !ts.isIdentifier(table.name) || !readonlyTable(source, table.name.text)) return false;
      const name = table.name.text;
      for (const user of this.importers(tableFile)) {
        if (user === tableFile) continue;
        const ref = this.analysis.files.get(user);
        const text = ref && this.analysis.inputs.readSource(ref.abs);
        if (text === undefined || text.includes(name) && !readonlyTable(parse(user, text), name)) return false;
      }
      return true;
    }, previous && ts.isMethodDeclaration(previous) &&
      !this.analysis.dependencies.get(change.file)?.some(dependency => affected.has(dependency)) ? {
      previous, oldHunks, hunks: change.hunks,
      isMethod: method => this.target(checker, checker.getSymbolAtLocation(method.name))?.id === change.id,
    } : undefined);
  }

  /** Base or interface method this declaration overrides, dispatched to from the base. */
  private overrideEdges(owned: GraphNode,
    method: ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration,
    name: ts.PropertyName, checker: ts.TypeChecker,
    add: (from: GraphNode, to: GraphNode, kind: EdgeKind, confidence: GraphEdge["confidence"],
      site: ts.Node) => void): void {
    const className = ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)
      ? name.text : undefined;
    const owner = method.parent;
    if (!className || !(ts.isClassDeclaration(owner) || ts.isClassExpression(owner))) return;
    for (const clause of owner.heritageClauses ?? []) {
      const kind: EdgeKind = clause.token === ts.SyntaxKind.ImplementsKeyword ? "implements" : "extends";
      for (const expression of clause.types) {
        const base = this.baseProperty(checker, expression, className);
        if (!base) continue;
        const target = this.target(checker, base);
        if (!target || target.kind !== "method" || target.id === owned.id) continue;
        // `from` depends on `to`: the base method dispatches to the override, so a change in
        // the override walks back to the base and from there to the base's callers.
        add(target, owned, kind, "inferred", method);
      }
    }
  }

  private baseProperty(checker: ts.TypeChecker, expression: ts.ExpressionWithTypeArguments,
    name: string): ts.Symbol | undefined {
    const types: Array<ts.Type | undefined> = [
      checker.getTypeAtLocation(expression),
      checker.getTypeAtLocation(expression.expression),
    ];
    const symbol = checker.getSymbolAtLocation(expression.expression);
    if (symbol) types.push(checker.getDeclaredTypeOfSymbol(symbol));
    for (const type of types) {
      if (!type) continue;
      const found = checker.getPropertyOfType(type, name);
      if (found) return found;
    }
    return undefined;
  }

  private route(call: ts.CallExpression, checker: ts.TypeChecker):
    { handler: ts.Expression; target: GraphNode; label: string } | undefined {
    const callee = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || !methods.has(callee.name.text) || call.arguments.length < 2) return;
    const [pattern, arg] = call.arguments;
    if (!pattern || !arg || !ts.isStringLiteralLike(pattern) || !pattern.text.startsWith("/")) return;
    const handler = unwrap(arg);
    if (this.names && !this.names.has(handler.getText().split(".").at(-1)!)) return undefined;
    const target = this.target(checker, checker.getSymbolAtLocation(handler.kind === ts.SyntaxKind.PropertyAccessExpression
      ? (handler as ts.PropertyAccessExpression).name : handler));
    if (target) return { handler, target, label: `${callee.name.text.toUpperCase()} ${pattern.text}` };
  }

  private nextEntries(source: ts.SourceFile, file: string, checker: ts.TypeChecker, entries: Map<string, EntryInfo>): void {
    const pkg = this.analysis.packageFor(file);
    if (!pkg || !["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some(key =>
      Object.hasOwn(pkg.manifest[key as "dependencies"] ?? {}, "next"))) return;
    const relative = path.posix.relative(pkg.dir, file).replace(/^src\//, "");
    const app = /^app\/(?:(.*)\/)?(route|page)\.([jt]sx?)$/.exec(relative);
    const pages = /^pages\/api\/(.+)\.[jt]sx?$/.exec(relative);
    if (!app && !pages) return;
    const moduleSymbol = checker.getSymbolAtLocation(source);
    if (!moduleSymbol) return;
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      const name = symbol.getName();
      const node = this.target(checker, symbol);
      if (!node) continue;
      const declaration = symbol.declarations?.[0];
      const line = declaration?.getSourceFile() === source
        ? lineOf(source, declaration.getStart(source)) : node.line;
      if (pages && name === "default") {
        const segments = (pages[1] ?? "").split("/");
        if (segments.at(-1) === "index") segments.pop();
        entries.set(node.id, entry("route", "ANY /api" + (segments.length ? "/" + segments.join("/") : ""), file, line));
      }
      if (app) {
        const route = "/" + (app[1] ?? "").split("/").filter(part => part && !/^\(.+\)$/.test(part)).join("/");
        if (app[2] === "route" && nextMethods.has(name)) entries.set(node.id, entry("route", `${name} ${route}`, file, line));
        if (app[2] === "page" && /x$/.test(app[3] ?? "") && name === "default") entries.set(node.id, entry("page", route, file, line));
      }
    }
  }

  private publicEntries(program: ts.Program, checker: ts.TypeChecker, projected: Map<string, BarrelProjection>):
    Map<string, EntryInfo> {
    const entries = new Map<string, EntryInfo>();
    const { root } = this.analysis.ctx;
    const exports = (file: string) => {
      const source = program.getSourceFile(path.join(root, file));
      const symbol = source && checker.getSymbolAtLocation(source);
      return symbol ? checker.getExportsOfModule(symbol) : [];
    };
    for (const file of this.analysis.publicFiles) {
      const view = projected.get(this.barrels.fsKey(path.join(root, file)));
      // Include original star exports from children loaded by other imports in
      // this Program, even if that child was omitted from the projected barrel.
      const visible = exports(file);
      const symbols = view && program.getSourceFile(path.join(root, file)) ?
        [...visible, ...view.branches.flatMap(branch => exports(branch.file)
          .filter(symbol => branch.names.has(symbol.name)))] : visible;
      for (const symbol of symbols) {
        const node = this.target(checker, symbol);
        if (node) entries.set(node.id, entry("public-api", symbol.name, file, 1));
      }
    }
    return entries;
  }
}

/** Reject declarations, property calls and bindings that already name a local symbol. */
function unboundCalls(source: ts.SourceFile, candidates: Set<string>): Set<string> {
  const bind = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) candidates.delete(name.text);
    else for (const entry of name.elements) if (ts.isBindingElement(entry)) bind(entry.name);
  };
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const variable of statement.declarationList.declarations) bind(variable.name);
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      bind(statement.name);
    } else if (ts.isImportDeclaration(statement) && statement.importClause) {
      const { name, namedBindings } = statement.importClause;
      if (name) bind(name);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) bind(namedBindings.name);
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const binding of namedBindings.elements) bind(binding.name);
      }
    } else if (ts.isImportEqualsDeclaration(statement)) {
      bind(statement.name);
    }
  }
  const found = new Set<string>();
  if (candidates.size) walk(source, node => {
    if (ts.isIdentifier(node) && candidates.has(node.text)) {
      const use = useSite(node);
      if (use.kind === "calls" && use.expression === node) found.add(node.text);
    }
  });
  return found;
}

function isMethod(node: ts.Node):
  node is ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration {
  return ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

function isDeclarationName(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  return (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) ||
    ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent) ||
    ts.isPropertySignature(parent) || ts.isTypeParameterDeclaration(parent) || ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) || ts.isJsxAttribute(parent) || ts.isLabeledStatement(parent)) &&
    (parent as ts.NamedDeclaration & { label?: ts.Identifier }).name === node;
}

function useSite(node: ts.Node): { kind: EdgeKind; expression: ts.Node } {
  let expression = node;
  let parent = expression.parent;
  if ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isElementAccessExpression(parent) && ts.isStringLiteralLike(node) && parent.argumentExpression === node)) {
    expression = parent;
    parent = parent.parent;
  }
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) ||
    ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isSatisfiesExpression(parent)) &&
    parent.expression === expression) {
    expression = parent;
    parent = parent.parent;
  }
  const ref = unwrapIfExpression(expression);
  if (parent && ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === expression ||
    ts.isTaggedTemplateExpression(parent) && parent.tag === expression)) return { kind: "calls", expression: ref };
  if (parent && (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) &&
    parent.tagName === expression) return { kind: "renders", expression: ref };
  if (parent && ts.isExpressionWithTypeArguments(parent) && parent.expression === expression &&
    ts.isHeritageClause(parent.parent)) {
    return { kind: parent.parent.token === ts.SyntaxKind.ImplementsKeyword ? "implements" : "extends", expression: ref };
  }
  return { kind: "references", expression: ref };
}

function unwrapIfExpression(node: ts.Node): ts.Node {
  return unwrap(node as ts.Expression);
}


/** Assigning a CommonJS export exposes a declaration without calling it. */
function exportsCommonJsValue(site: ts.Node): boolean {
  const holder = site.parent;
  const expression = ts.isPropertyAssignment(holder) || ts.isShorthandPropertyAssignment(holder)
    ? holder.parent.parent : holder;
  if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
  return /^(?:module\.exports|exports)(?:\.|\[|$)/.test(expression.left.getText());
}
