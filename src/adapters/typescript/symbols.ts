import path from "node:path";
import ts from "typescript";
import type { FileRef } from "../../core/adapter.js";
import type { EdgeKind, EntryInfo, Graph, GraphEdge, GraphNode } from "../../core/model.js";
import { isGraph, requestKey, symbolNamespace, type CachedSymbols, type Inputs } from "./cached-state.js";
import type { Project } from "./projects.js";
import { Analysis, entry, extractFacts, sortGraph } from "./modules.js";
import { Declarations, claims, fileNode, language, lineOf, relativeFile, unwrap, walk } from "./syntax.js";

const methods = new Set(["get", "post", "put", "patch", "delete", "all"]);
const nextMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

interface FileUses {
  edges: GraphEdge[];
  nodes: Map<string, GraphNode>;
  entries: Map<string, EntryInfo>;
  unresolved: Array<{ node: ts.Identifier; from: GraphNode }>;
}

export class Symbols {
  private readonly programs = new Map<Project, { roots: Set<string>; host: ts.CompilerHost; program?: ts.Program }>();
  private cachedResults?: Record<string, Graph>;
  private cachedInputs: Inputs = [];
  private publicPoints?: Map<string, EntryInfo>;
  private readonly guessFiles = new Map<string, string[]>();
  private reverseImports?: Map<string, string[]>;
  private readonly importerCache = new Map<string, Set<string>>();
  private readonly valueNodes = new Map<ts.Symbol, GraphNode | undefined>();
  private readonly declarations = new Map<ts.SourceFile, Declarations>();
  private readonly uses = new Map<ts.SourceFile, FileUses>();

  constructor(private readonly analysis: Analysis) {}

  private compilerHost(project: Project): ts.CompilerHost {
    const { analysis } = this;
    return Object.assign(ts.createCompilerHost(project.options, true), {
      fileExists: analysis.host.fileExists,
      directoryExists: analysis.host.directoryExists,
      readFile: analysis.host.readFile,
      realpath: analysis.host.realpath,
      getDirectories: analysis.host.getDirectories,
      getCurrentDirectory: () => project.dir,
      resolveModuleNameLiterals: (literals: readonly ts.StringLiteralLike[], file: string,
        _redirected: ts.ResolvedProjectReference | undefined, _options: ts.CompilerOptions, source: ts.SourceFile) =>
        literals.map(literal => analysis.projects.resolve(literal.text, file,
          ts.getModeForUsageLocation(source, literal, analysis.projects.forFile(file).options))),
    } satisfies Partial<ts.CompilerHost>);
  }

  resolve(targets: string[], candidates: FileRef[]): Graph {
    const { cache, symbolKey, inputs, ctx } = this.analysis;
    const key = requestKey(targets, candidates);
    if (!this.cachedResults) {
      const saved = cache.get(symbolNamespace, "workspace", symbolKey) as CachedSymbols | undefined;
      if (saved?.results && inputs.matches(saved.inputs)) {
        this.cachedResults = saved.results;
        this.cachedInputs = saved.inputs;
      } else {
        this.cachedResults = {};
      }
    }
    const hit = this.cachedResults[key];
    if (isGraph(hit)) return hit;

    const graph = this.build(targets, candidates);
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

  private build(targets: string[], candidates: FileRef[]): Graph {
    const { analysis } = this;
    if (!this.guessFiles.size) {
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
    const provided = new Map(candidates.map(file => [file.path, file]));
    const guessed = new Map<string, string[]>();
    for (const id of targets) {
      const hash = id.indexOf("#");
      if (hash < 0) continue;
      const name = id.slice(hash + 1).split(".").at(-1)!;
      const matchingFiles = this.guessFiles.get(name);
      if (!matchingFiles) continue;
      const source = id.slice(0, hash);
      // A call in an importing file has import context and cannot be a name-only guess.
      const reached = this.importers(source);
      for (const file of matchingFiles) {
        if (reached.has(file)) continue;
        const ids = guessed.get(file) ?? [];
        ids.push(id);
        guessed.set(file, ids);
      }
    }

    const files = new Map(provided);
    for (const file of guessed.keys()) {
      const ref = analysis.files.get(file);
      if (ref) files.set(file, ref);
    }
    const root = analysis.ctx.root;
    for (const file of [...files.keys(), ...targetFiles]) {
      if (!claims(file)) continue;
      const absolute = path.join(root, file);
      const project = analysis.projects.forFile(absolute);
      let state = this.programs.get(project);
      if (!state) {
        state = { roots: new Set(), host: this.compilerHost(project) };
        this.programs.set(project, state);
      }
      if (!state.program?.getSourceFile(absolute)) state.roots.add(absolute);
    }
    for (const [project, state] of this.programs) {
      if (state.program?.getRootFileNames().length === state.roots.size) continue;
      state.program = ts.createProgram({ rootNames: [...state.roots], options: project.options,
        host: state.host, oldProgram: state.program });
      this.declarations.clear();
      this.uses.clear();
      this.valueNodes.clear();
      this.publicPoints = undefined;
    }
    const nodes = new Map<string, GraphNode>();
    this.publicPoints ??= this.collectPublicEntries();
    const entries = new Map(this.publicPoints);
    const edges = new Map<string, GraphEdge>();
    const add = (edge: GraphEdge, indexed: FileUses): void => {
      const key = JSON.stringify([edge.from, edge.to, edge.kind, edge.confidence]);
      if (!edges.has(key) || edges.get(key)!.line > edge.line) edges.set(key, edge);
      for (const id of [edge.from, edge.to]) {
        const node = indexed.nodes.get(id);
        if (node) nodes.set(id, node);
      }
    };

    for (const file of [...files.keys()].sort()) {
      const absolute = path.join(root, file);
      const program = this.programs.get(analysis.projects.forFile(absolute))?.program;
      const source = program?.getSourceFile(absolute);
      if (!program || !source) continue;
      const indexed = this.index(source, file, program.getTypeChecker());
      if (provided.has(file)) {
        for (const [id, point] of indexed.entries) entries.set(id, point);
        for (const edge of indexed.edges) if (targetSet.has(edge.to)) add(edge, indexed);

      }
      for (const id of guessed.get(file) ?? []) {
        const name = id.slice(id.indexOf("#") + 1).split(".").at(-1);
        // File extraction indexes only identifier calls. The checker rejects shadowed calls.
        for (const { node, from } of indexed.unresolved) {
          if (node.text !== name) continue;
          nodes.set(from.id, from);
          add({ from: from.id, to: id, kind: "calls", confidence: "name-match", file,
            line: lineOf(source, node.getStart(source)) }, indexed);
        }
      }
    }
    for (const file of targetFiles) {
      const absolute = path.join(root, file);
      const program = this.programs.get(analysis.projects.forFile(absolute))?.program;
      const source = program?.getSourceFile(absolute);
      if (!program || !source) continue;
      const indexed = this.index(source, file, program.getTypeChecker());
      for (const [id, node] of indexed.nodes) {
        if (targetSet.has(id) && !nodes.has(id)) nodes.set(id, node);
      }
    }
    for (const [id, point] of entries) {
      const node = nodes.get(id);
      if (node) nodes.set(id, { ...node, entry: point, kind: point.kind === "route" &&
        point.file === node.file && point.line === node.line ? "route" : node.kind });
    }
    return sortGraph({ nodes: [...nodes.values()], edges: [...edges.values()],
      unverified: candidates.flatMap(file => analysis.facts.get(file.path)?.unverified ?? []) });
  }

  private importers(file: string): Set<string> {
    const cached = this.importerCache.get(file);
    if (cached) return cached;
    const reached = new Set([file]);
    const reverse = this.reverseImports ??= this.buildReverseImports();
    for (const id of reached) {
      for (const importer of reverse.get(id) ?? []) reached.add(importer);
    }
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
      decls = new Declarations(source, file);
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
      if (!file || !claims(file)) continue;
      const decls = this.decls(source, file);
      const found = decls.get(declaration);
      if (found) return found.node;
      if (ts.isExportAssignment(declaration)) {
        const actual = checker.getSymbolAtLocation(declaration.expression);
        if (actual && actual !== symbol) {
          // Only follow a concrete declaration here to avoid recursive export aliases.
          const value = actual.valueDeclaration;
          if (value?.getSourceFile() === source) return decls.get(value)?.node;
        }
      }
    }
    return undefined;
  }

  private index(source: ts.SourceFile, file: string, checker: ts.TypeChecker): FileUses {
    const cached = this.uses.get(source);
    if (cached) return cached;
    const decls = this.decls(source, file);
    const owner = this.analysis.fileNodes.get(file) ?? fileNode(file);
    const indexed: FileUses = { nodes: new Map([[file, owner]]), edges: [], entries: new Map(), unresolved: [] };
    this.uses.set(source, indexed);
    this.nextEntries(source, file, checker, indexed.entries);
    const facts = this.analysis.facts.get(file) ?? extractFacts(file, source.text);
    if (!this.analysis.facts.has(file)) this.analysis.facts.set(file, facts);
    const called = new Set(facts.called);
    const routes = new Map<ts.Node, GraphNode>();
    const add = (from: GraphNode, to: GraphNode, kind: EdgeKind, confidence: GraphEdge["confidence"],
      site: ts.Node): void => {
      if (from.id === to.id) return;
      indexed.nodes.set(from.id, from);
      indexed.nodes.set(to.id, to);
      indexed.edges.push({ from: from.id, to: to.id, kind, confidence, file,
        line: lineOf(source, site.getStart(source)) });
    };
    walk(source, node => {
      const decl = decls.get(node);
      if (decl) indexed.nodes.set(decl.node.id, decl.node);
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
      const from = owner.isTest ? owner : decls.enclosing(node)?.node ?? owner;
      const importName = ts.isImportSpecifier(node.parent) || ts.isImportClause(node.parent) ||
        ts.isNamespaceImport(node.parent);
      if (importName && !owner.isTest) return;
      if (ts.isExportSpecifier(node.parent)) return;
      const use = useSite(node);
      if (routes.has(use.expression)) return;
      const kind = use.kind;
      const symbolAt = ts.isShorthandPropertyAssignment(node.parent) ?
        checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const to = this.target(checker, symbolAt);
      if (to) {
        add(from, to, owner.isTest && from.file !== to.file ? "tests" : kind, "resolved", node);
      } else if (!symbolAt && kind === "calls" && ts.isIdentifier(node) && called.has(node.text) &&
        use.expression === node) {
        indexed.unresolved.push({ node, from });
      }
    });
    return indexed;
  }

  private route(call: ts.CallExpression, checker: ts.TypeChecker):
    { handler: ts.Expression; target: GraphNode; label: string } | undefined {
    const callee = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || !methods.has(callee.name.text) || call.arguments.length < 2) return;
    const [pattern, arg] = call.arguments;
    if (!pattern || !arg || !ts.isStringLiteralLike(pattern) || !pattern.text.startsWith("/")) return;
    const handler = unwrap(arg);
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

  private collectPublicEntries(): Map<string, EntryInfo> {
    const points = new Map<string, EntryInfo>();
    for (const { program } of this.programs.values()) {
      if (!program) continue;
      for (const [id, point] of this.publicEntries(program, program.getTypeChecker())) points.set(id, point);
    }
    return points;
  }

  private publicEntries(program: ts.Program, checker: ts.TypeChecker): Map<string, EntryInfo> {
    const entries = new Map<string, EntryInfo>();
    for (const file of this.analysis.publicFiles) {
      const source = program.getSourceFile(path.join(this.analysis.ctx.root, file));
      const moduleSymbol = source && checker.getSymbolAtLocation(source);
      if (!moduleSymbol) continue;
      for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
        const node = this.target(checker, symbol);
        if (node) entries.set(node.id, entry("public-api", symbol.name, file, 1));
      }
    }
    return entries;
  }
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
