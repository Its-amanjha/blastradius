import { mkdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { AdapterContext, FileRef } from "../../core/adapter.js";
import type { EntryInfo, Graph, GraphEdge, GraphNode, Unverified } from "../../core/model.js";
import { Cache } from "../../core/cache.js";
import { FileStamps } from "../../core/file-stamps.js";
import { CompilerInputs } from "./compiler-inputs.js";
import { factsNamespace as namespace, inventoryKey, isGraph, moduleNamespace, nestedWarning, useKey,
  type CachedModules } from "./cached-state.js";
import { claims, fileNode, language, lineOf, parse, relativeFile, unwrap, walk } from "./syntax.js";

interface Facts {
  imports: Array<{ specifier: string; line: number }>;
  called: string[];
  guessCalls: string[];
  unverified: Unverified[];
  workers: Array<{ specifier: string; line: number }>;
  shebang: boolean;
}

export interface Manifest {
  private?: boolean;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  main?: string;
  exports?: unknown;
  bin?: string | Record<string, string>;
}

export class Analysis {
  readonly options: ts.CompilerOptions;
  readonly resolution: ts.ModuleResolutionCache;
  readonly cache: Cache;
  readonly inputs: CompilerInputs;
  readonly host: CompilerInputs["host"];
  workspaceKey = "";
  symbolKey = "";
  private configWarning?: string;
  readonly facts = new Map<string, Facts>();
  readonly files = new Map<string, FileRef>();
  readonly dependencies = new Map<string, string[]>();
  readonly fileNodes = new Map<string, GraphNode>();
  readonly publicFiles = new Set<string>();
  private readonly manifests = new Map<string, Manifest | undefined>();
  private readonly nearest = new Map<string, { dir: string; manifest: Manifest } | undefined>();

  constructor(readonly ctx: AdapterContext) {
    this.cache = ctx.cache ?? Cache.load(ctx.cacheDir);
    this.inputs = new CompilerInputs(ctx.fileStamps ?? new FileStamps());
    this.host = this.inputs.host;
    try { mkdirSync(ctx.cacheDir, { recursive: true }); } catch { /* caching is best effort */ }
    const config = ["tsconfig.json", "jsconfig.json"].map(name => path.join(ctx.root, name)).find(this.host.fileExists);
    const options: ts.CompilerOptions = {
      module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
    };
    if (config) {
      const read = ts.readConfigFile(config, this.host.readFile);
      if (read.error) {
        this.configWarning = ts.flattenDiagnosticMessageText(read.error.messageText, "\n");
        ctx.warn(this.configWarning);
      }
      else Object.assign(options, ts.parseJsonConfigFileContent(read.config, { ...this.host, readDirectory: () => [] },
        ctx.root, undefined, config).options);
      if (options.moduleResolution === ts.ModuleResolutionKind.NodeNext) options.module = ts.ModuleKind.NodeNext;
      if (options.moduleResolution === ts.ModuleResolutionKind.Node16) options.module = ts.ModuleKind.Node16;
    }
    this.options = { ...options, allowJs: true, noEmit: true, skipLibCheck: true };
    this.resolution = ts.createModuleResolutionCache(ctx.root,
      file => ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase(), this.options);
  }

  packageFor(file: string): { dir: string; manifest: Manifest } | undefined {
    const dirname = path.posix.dirname(file);
    if (this.nearest.has(dirname)) return this.nearest.get(dirname);
    let current = dirname;
    let result: { dir: string; manifest: Manifest } | undefined;
    for (;;) {
      if (!this.manifests.has(current)) {
        const text = this.host.readFile(path.join(this.ctx.root, current, "package.json"));
        let pkg: Manifest | undefined;
        if (text) {
          try {
            const parsed: unknown = JSON.parse(text);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) pkg = parsed as Manifest;
          } catch { /* malformed metadata */ }
        }
        this.manifests.set(current, pkg);
      }
      const manifest = this.manifests.get(current);
      if (manifest) {
        result = { dir: current, manifest };
        break;
      }
      if (current === ".") break;
      current = path.posix.dirname(current);
    }
    this.nearest.set(dirname, result);
    return result;
  }

  resolve(specifier: string, containingFile: string): string | undefined {
    const hit = ts.resolveModuleName(specifier, containingFile, this.options, this.host, this.resolution).resolvedModule;
    return hit && relativeFile(this.ctx.root, hit.resolvedFileName);
  }

  moduleGraph(files: FileRef[]): Graph {
    const { cache } = this;
    const candidates = [...files].filter(file => claims(file.path)).sort((a, b) => a.path.localeCompare(b.path));
    const edges: GraphEdge[] = [];
    const unverified: Unverified[] = [];
    this.workspaceKey = inventoryKey(this.ctx.root, candidates);
    const saved = cache.get(moduleNamespace, "workspace", this.workspaceKey) as CachedModules | undefined;
    for (const file of candidates) {
      this.files.set(file.path, file);
      const cached = cache.get(namespace, file.path, file.hash) as Facts | undefined;
      if (cached) this.facts.set(file.path, cached);
      else {
        const text = this.host.readFile(file.abs);
        if (text === undefined) throw new Error(`Cannot read ${file.path}`);
        const facts = extractFacts(file.path, text);
        cache.set(namespace, file.path, file.hash, facts);
        this.facts.set(file.path, facts);
      }
    }
    cache.prune(namespace, this.files.keys());

    if (saved && isGraph(saved.graph) && Array.isArray(saved.publicFiles) && this.inputs.matches(saved.inputs)) {
      for (const node of saved.graph.nodes) this.fileNodes.set(node.id, node);
      for (const file of saved.publicFiles) this.publicFiles.add(file);
      for (const edge of saved.graph.edges) {
        const deps = this.dependencies.get(edge.from) ?? [];
        deps.push(edge.to);
        this.dependencies.set(edge.from, deps);
      }
      this.setSymbolKey(saved.graph);
      if (saved.nested) this.warnNested();
      if (!this.ctx.cache) cache.save();
      return saved.graph;
    }

    const checkedDirs = new Set<string>();
    let nested = false;
    for (const file of candidates) {
      const node = fileNode(file.path);
      this.fileNodes.set(file.path, node);
      if (this.facts.get(file.path)?.shebang) node.entry = { kind: "cli", label: node.name, file: file.path, line: 1 };
      for (let dir = path.posix.dirname(file.path); dir !== "." && !checkedDirs.has(dir); dir = path.posix.dirname(dir)) {
        checkedDirs.add(dir);
        nested ||= this.host.fileExists(path.join(this.ctx.root, dir, "tsconfig.json")) ||
          this.host.fileExists(path.join(this.ctx.root, dir, "jsconfig.json"));
      }
    }
    if (nested) this.warnNested();

    const packages = new Map<string, Manifest>();
    for (const file of candidates) {
      const pkg = this.packageFor(file.path);
      if (pkg) packages.set(pkg.dir, pkg.manifest);
      const facts = this.facts.get(file.path)!;
      unverified.push(...facts.unverified);
      const imported = new Set<string>();
      for (const { specifier, line } of facts.imports) {
        const target = this.resolve(specifier, file.abs);
        if (target && this.files.has(target) && !imported.has(target)) {
          imported.add(target);
          edges.push({ from: file.path, to: target, file: file.path, line, kind: "imports", confidence: "resolved" });
        } else if (!target && /^\.\.?\//.test(specifier)) {
          unverified.push({ file: file.path, line, reason: `unresolved import "${specifier}"`, language });
        }
      }
      this.dependencies.set(file.path, [...imported]);
      for (const worker of facts.workers) {
        const target = this.resolve(worker.specifier, file.abs);
        const node = target && this.fileNodes.get(target);
        if (node && !node.entry) node.entry = { kind: "worker", label: node.name, file: file.path, line: worker.line };
      }
    }
    for (const [dir, manifest] of packages) this.packageEntries(dir, manifest);
    const graph = sortGraph({ nodes: [...this.fileNodes.values()], edges, unverified });
    this.setSymbolKey(graph);
    cache.set(moduleNamespace, "workspace", this.workspaceKey, {
      graph, publicFiles: [...this.publicFiles], nested, inputs: this.inputs.snapshot(), configWarning: this.configWarning,
    } satisfies CachedModules);
    if (!this.ctx.cache) cache.save();
    return graph;
  }

  private setSymbolKey(graph: Graph): void {
    this.symbolKey = useKey(this.workspaceKey, graph, [...this.publicFiles]);
  }

  private warnNested(): void {
    this.ctx.warn(nestedWarning);
  }

  private packageEntries(dir: string, pkg: Manifest): void {
    const packageFile = path.posix.join(dir, "package.json");
    const bins = typeof pkg.bin === "string" ? [pkg.bin] :
      pkg.bin && typeof pkg.bin === "object" ? Object.values(pkg.bin) : [];
    for (const bin of bins) {
      if (typeof bin !== "string") continue;
      const file = path.posix.join(dir, bin);
      const node = this.fileNodes.get(file);
      if (node) node.entry = { kind: "cli", label: node.name, file: packageFile, line: 1 };
    }
    if (pkg.private === true) return;
    const resolveEntry = (entry: unknown): void => {
      if (typeof entry === "string") {
        const file = path.posix.join(dir, entry);
        if (file.includes("*")) {
          const [prefix = "", suffix = "", extra] = file.split("*");
          if (extra === undefined) {
            for (const candidate of this.files.keys()) {
              if (candidate.startsWith(prefix) && candidate.endsWith(suffix)) this.publicFiles.add(candidate);
            }
          }
        } else {

          const target = this.files.has(file) ? file :
            this.resolve("./" + entry.replace(/^\.\//, ""), path.join(this.ctx.root, packageFile));
          if (target && this.files.has(target)) this.publicFiles.add(target);
        }
      } else if (entry && typeof entry === "object") {
        for (const value of Object.values(entry)) resolveEntry(value);
      }
    };
    resolveEntry(pkg.main);
    resolveEntry(pkg.exports);
  }
}

export function sortGraph(graph: Graph): Graph {
  graph.nodes.sort((a, b) => a.id.localeCompare(b.id));
  graph.edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) ||
    a.kind.localeCompare(b.kind) || a.line - b.line);
  graph.unverified.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) ||
    a.reason.localeCompare(b.reason));
  return graph;
}

export function extractFacts(file: string, text: string): Facts {
  const source = parse(file, text);
  const imports = new Map<string, { specifier: string; line: number }>();
  const called = new Set<string>();
  const unverified: Unverified[] = [];
  const workers: Facts["workers"] = [];
  const addImport = (specifier: string, position: number): void => {
    const line = lineOf(source, position);
    imports.set(specifier + ":" + line, { specifier, line });
  };
  for (const entry of ts.preProcessFile(text, true, true).importedFiles) addImport(entry.fileName, entry.pos);
  walk(source, node => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee)) called.add(callee.text);
      let reason: string | undefined;
      if (ts.isElementAccessExpression(callee) && !ts.isStringLiteralLike(unwrap(callee.argumentExpression)) &&
        !ts.isNumericLiteral(unwrap(callee.argumentExpression))) {
        reason = "call via string key (obj[key]())";
      } else if (callee.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(callee) && callee.text === "require") {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) addImport(arg.text, arg.getStart(source));
        else reason = callee.kind === ts.SyntaxKind.ImportKeyword ? "dynamic import(expr)" : "dynamic require(expr)";
      }
      if (reason) unverified.push({ file, line: lineOf(source, node.getStart(source)), reason, language });
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Worker") {
      const arg = node.arguments?.[0];
      if (arg && ts.isNewExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === "URL") {
        const [target, base] = arg.arguments ?? [];
        if (target && ts.isStringLiteralLike(target) && base && ts.isPropertyAccessExpression(base) &&
          base.name.text === "url" && ts.isMetaProperty(base.expression) &&
          base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
          workers.push({ specifier: target.text, line: lineOf(source, node.getStart(source)) });
        }
      }
    }
  });
  const bound = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      if (clause?.name) bound.add(clause.name.text);
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) bound.add(named.name.text);
      if (named && ts.isNamedImports(named)) {
        for (const item of named.elements) if (!item.isTypeOnly) bound.add(item.name.text);
      }
    }
    if (ts.isFunctionDeclaration(statement) && statement.name) bound.add(statement.name.text);
  }
  return { imports: [...imports.values()], called: [...called].sort(),
    guessCalls: [...called].filter(name => !bound.has(name)).sort(),
    unverified, workers, shebang: text.startsWith("#!") };
}

export function entry(kind: EntryInfo["kind"], label: string, file: string, line: number): EntryInfo {
  return { kind, label, file, line };
}
