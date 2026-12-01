import { extractCallerSpellings, type CallerSpellings } from "./caller-names.js";
import { mkdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { AdapterContext, FileRef } from "../../core/adapter.js";
import type { EntryInfo, Graph, GraphEdge, GraphNode, Unverified } from "../../core/model.js";
import { Cache } from "../../core/cache.js";
import { FileStamps } from "../../core/file-stamps.js";
import { CompilerInputs } from "./compiler-inputs.js";
import { digest, factsNamespace as namespace, inventoryKey, isGraph, matchesInputs, moduleNamespace, rememberFacts, semanticRefs,
  sourceShape, type SourceShape,
  structuralSources, useKey,
  type CachedModules } from "./cached-state.js";
import { Projects, type Manifest } from "./projects.js";
import { claims, fileNode, language, lineOf, parse, relativeFile, unwrap, walk } from "./syntax.js";

interface ClassShape {
  name: string;
  bases: string[];
  methods: string[];
}

interface Facts {
  shallow?: boolean;
  spellings?: CallerSpellings;
  semanticHash: string;
  shape?: SourceShape;
  moduleHash: string;
  imports: Array<{ specifier: string; line: number; requireMode?: boolean }>;
  called: string[];
  guessCalls: string[];
  unverified: Unverified[];
  /** Classes with a base list, for counting how many classes override a method. */
  classes: ClassShape[];
  workers: Array<{ specifier: string; line: number; requireMode?: boolean }>;
  shebang: boolean;
  script: boolean;
  augmentation: boolean;
}

export class Analysis {
  readonly projects: Projects;
  readonly cache: Cache;
  readonly inputs: CompilerInputs;
  readonly host: CompilerInputs["host"];
  workspaceKey = "";
  symbolKey = "";
  private readonly warnings = new Set<string>();
  readonly facts = new Map<string, Facts>();
  readonly files = new Map<string, FileRef>();
  readonly dependencies = new Map<string, string[]>();
  readonly fileNodes = new Map<string, GraphNode>();
  readonly publicFiles = new Set<string>();
  readonly sources = new Set<string>();
  private readonly stamps: FileStamps;
  constructor(readonly ctx: AdapterContext) {
    this.cache = ctx.cache ?? Cache.load(ctx.cacheDir);
    this.stamps = ctx.fileStamps ?? new FileStamps();
    this.inputs = new CompilerInputs(this.stamps, new Map(Object.entries(ctx.historicalSources ?? {})
      .map(([file, text]) => [path.resolve(ctx.root, file), text])),
      new Set([...(ctx.historicalExcluded ?? [])].map(file => path.resolve(ctx.root, file))));
    this.host = this.inputs.host;
    try { mkdirSync(ctx.cacheDir, { recursive: true }); } catch { /* caching is best effort */ }
    this.projects = new Projects(ctx.root, this.host, warning => {
      if (this.warnings.has(warning)) return;
      this.warnings.add(warning);
      ctx.warn(warning);
    });
  }

  packageFor(file: string) {
    return this.projects.packageFor(file);
  }

  resolve(specifier: string, containingFile: string, requireMode = false): string | undefined {
    const project = this.projects.forFile(containingFile);
    const mode = requireMode ? ts.ModuleKind.CommonJS :
      ts.getImpliedNodeFormatForFile(containingFile, project.resolution.getPackageJsonInfoCache(),
        this.host, project.options);
    const hit = this.projects.resolve(specifier, containingFile, mode).resolvedModule;
    return hit && relativeFile(this.ctx.root, hit.resolvedFileName);
  }

  moduleGraph(files: FileRef[]): Graph {
    const { cache } = this;
    const shallow = (this.ctx as AdapterContext & { largeCallerSearch?: boolean }).largeCallerSearch === true;
    const candidates = [...files].filter(file => claims(file.path)).sort((a, b) => a.path.localeCompare(b.path));
    const edges: GraphEdge[] = [];
    const unverified: Unverified[] = [];
    for (const [index, file] of candidates.entries()) {
      if (index % 64 === 0 && this.ctx.analysisBudget && !this.ctx.analysisBudget.checkpoint()) {
        this.ctx.analysisBudget.omit(candidates.splice(index).map(ref => ref.path));
        break;
      }
      this.files.set(file.path, file);
      this.sources.add(path.resolve(file.abs));
      const cached = cache.get(namespace, file.path, file.hash) as Facts | undefined;
      if (cached && (shallow ? cached.spellings : !cached.shallow)) this.facts.set(file.path, cached);
      else {
        const text = this.inputs.readSource(file.abs);
        if (text === undefined) throw new Error(`Cannot read ${file.path}`);
        const facts = shallow ? extractImportFacts(file.path, text, file.hash) : extractFacts(file.path, text);
        rememberFacts(cache, file, facts);
        this.facts.set(file.path, facts);
      }
    }
    this.workspaceKey = inventoryKey(this.ctx.root, semanticRefs(cache, candidates));
    const moduleKey = inventoryKey(this.ctx.root, semanticRefs(cache, candidates, "moduleHash"));
    const moduleStorage = shallow ? moduleNamespace + ":caller" : moduleNamespace;
    const saved = cache.get(moduleStorage, "workspace", moduleKey) as CachedModules | undefined;
    cache.prune(namespace, this.files.keys());
    this.projects.initialize(candidates);

    if (saved && isGraph(saved.graph) && Array.isArray(saved.publicFiles) && Array.isArray(saved.contentInputs) &&
      matchesInputs(this.stamps, saved.inputs, structuralSources(this.sources, saved))) {
      for (const warning of saved.warnings ?? []) this.ctx.warn(warning);
      for (const node of saved.graph.nodes) this.fileNodes.set(node.id, node);
      for (const file of saved.publicFiles) this.publicFiles.add(file);
      for (const edge of saved.graph.edges) {
        const deps = this.dependencies.get(edge.from) ?? [];
        deps.push(edge.to);
        this.dependencies.set(edge.from, deps);
      }
      this.setSymbolKey(saved.graph);

      if (!this.ctx.cache) cache.save();
      return saved.graph;
    }

    for (const file of candidates) {
      const node = fileNode(file.path);
      this.fileNodes.set(file.path, node);
      if (this.facts.get(file.path)?.shebang) node.entry = { kind: "cli", label: node.name, file: file.path, line: 1 };
    }

    const packages = new Map<string, Manifest>();
    for (const [index, file] of candidates.entries()) {
      if (index % 64 === 0 && this.ctx.analysisBudget && !this.ctx.analysisBudget.checkpoint()) {
        this.ctx.analysisBudget.omit(candidates.slice(index).map(ref => ref.path));
        break;
      }
      const pkg = this.packageFor(file.path);
      if (pkg) packages.set(pkg.dir, pkg.manifest);
      const facts = this.facts.get(file.path)!;
      unverified.push(...facts.unverified);
      const imported = new Set<string>();
      for (const { specifier, line, requireMode } of facts.imports) {
        const target = this.resolve(specifier, file.abs, requireMode);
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
    if (!this.ctx.analysisBudget?.exhausted) cache.set(moduleStorage, "workspace", moduleKey, {
      graph, publicFiles: [...this.publicFiles], warnings: [...this.warnings], inputs: this.inputs.snapshot(),
      contentInputs: [...this.inputs.contentInputs],
    } satisfies CachedModules);
    if (!this.ctx.cache) cache.save();
    return graph;
  }

  matches(inputs: CachedModules["inputs"]): boolean {
    return matchesInputs(this.stamps, inputs, this.sources);
  }

  private setSymbolKey(graph: Graph): void {
    this.symbolKey = useKey(this.workspaceKey, graph, [...this.publicFiles]);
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

          const manifest = path.join(this.ctx.root, packageFile);
          const hit = this.files.has(file) ? undefined :
            this.projects.packageTarget(dir, entry, this.projects.forFile(manifest));
          const target = this.files.has(file) ? file : hit && relativeFile(this.ctx.root, hit.resolvedFileName);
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

export function extractImportFacts(file: string, text: string, hash: string): Facts {
  // These syntactic forms need information the dependency scanner omits.
  if (/\b(?:export\s*\*\s+as|declare\s+(?:global|module)|class\s+[\w$]+\s+(?:extends|implements)|new\s+Worker)\b/.test(text)) {
    return { ...extractFacts(file, text), spellings: extractCallerSpellings(text) };
  }
  let offset = 0;
  let line = 1;
  const imports = (/\b(?:import|require|export|define)\b/.test(text) ? ts.preProcessFile(text, true, true).importedFiles : [])
    .sort((a, b) => a.pos - b.pos)
    .map(item => {
      for (let pos = text.indexOf("\n", offset); pos >= 0 && pos < item.pos; pos = text.indexOf("\n", pos + 1)) {
        line++;
        offset = pos + 1;
      }
      const requireMode = /\brequire\s*\(\s*$/.test(text.slice(Math.max(0, item.pos - 48), item.pos));
      return { specifier: item.fileName, line, requireMode: requireMode || undefined };
    });
  const shebang = text.startsWith("#!");
  const script = !/\b(?:import|export|require|module\.exports)\b/.test(text);
  return { shallow: true, spellings: extractCallerSpellings(text), semanticHash: hash, moduleHash: digest([imports, shebang]), imports,
    called: [], guessCalls: [], unverified: [], classes: [], workers: [], shebang, script, augmentation: false };
}

export function extractFacts(file: string, text: string): Facts {
  const source = parse(file, text);
  const equivalent: Array<[number, number, string]> = [];
  const operands: SourceShape["operands"] = [];
  const imports = new Map<string, { specifier: string; line: number; requireMode?: boolean }>();
  const called = new Set<string>();
  const unverified: Unverified[] = [];
  const workers: Facts["workers"] = [];
  const classes: ClassShape[] = [];
  let augmentation = false;
  const addImport = (specifier: string, position: number, requireMode?: boolean): void => {
    const line = lineOf(source, position);
    imports.set(specifier + ":" + line, { specifier, line, requireMode });
  };
  for (const entry of ts.preProcessFile(text, true, true).importedFiles) addImport(entry.fileName, entry.pos);
  walk(source, node => {
    // `ts.preProcessFile` reports every module specifier except `export * as ns from "./x"`,
    // so take the specifier of every export declaration as well. A re-export is a real module
    // dependency: without it a barrel cannot pass a name on, and a consumer that only reaches
    // the changed file through that barrel is never even considered.
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      addImport(node.moduleSpecifier.text, node.moduleSpecifier.getStart(source));
    }
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      const bases: string[] = [];
      for (const clause of node.heritageClauses ?? []) {
        for (const type of clause.types) {
          const text = type.expression.getText(source);
          bases.push(text.slice(text.lastIndexOf(".") + 1));
        }
      }
      if (bases.length) {
        const methods: string[] = [];
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) && !ts.isGetAccessorDeclaration(member) &&
            !ts.isSetAccessorDeclaration(member)) continue;
          const name = member.name;
          if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) {
            methods.push(name.text);
          }
        }
        classes.push({ name: node.name.text, bases, methods });
      }
    }
    if (ts.isReturnStatement(node) && node.expression) {
      const newline = text.indexOf("\n", node.end);
      let end = newline < 0 ? text.length : newline;
      if (text[end - 1] === "\r") end--;
      const suffix = text.slice(node.end, end);
      // Plain trailing prose cannot affect the return expression or any
      // reported line. Directives and all other comments remain exact inputs.
      if (suffix && /^[\t ]*(?:\/\/[\t ]+[A-Za-z0-9 .,!?_()-]+)?$/.test(suffix)) {
        equivalent.push([node.end, end, ""]);
      }
    }
    if (ts.isNumericLiteral(node) && ts.isBinaryExpression(node.parent) &&
      node.parent.right === node && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      ts.isCallExpression(node.parent.parent) && node.parent.parent.arguments.some(arg => arg === node.parent) &&
      /^(?:0|[1-9][0-9]*)$/.test(node.getText(source))) {
      // The checker sees the type of the + expression at the call site.
      // The decimal operand cannot change that type or any symbol reference.
      // Leave standalone literals and constant/property expressions exact.
      equivalent.push([node.getStart(source), node.end, "0"]);
      const statement = node.parent.parent.parent;
      if (ts.isExpressionStatement(statement) || ts.isReturnStatement(statement)) {
        let insideSignature = false;
        for (let owner = statement.parent; owner; owner = owner.parent) {
          if (ts.isParameter(owner) || ts.isPropertyDeclaration(owner) || ts.isDecorator(owner) ||
            ts.isComputedPropertyName(owner)) insideSignature = true;
        }
        if (!insideSignature) operands.push([node.getStart(source), node.end]);
      }
    }
    if (ts.isModuleDeclaration(node) &&
      (ts.isStringLiteral(node.name) || !!(node.flags & ts.NodeFlags.GlobalAugmentation))) augmentation = true;
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee)) called.add(callee.text);
      let reason: string | undefined;
      if (ts.isElementAccessExpression(callee) && !ts.isStringLiteralLike(unwrap(callee.argumentExpression)) &&
        !ts.isNumericLiteral(unwrap(callee.argumentExpression))) {
        reason = "call via string key (obj[key]())";
      } else if (callee.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(callee) && callee.text === "require") {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) addImport(arg.text, arg.getStart(source), ts.isIdentifier(callee));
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
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics;
  let normalized = text;
  if (equivalent.length && !diagnostics?.length) {
    const chunks: string[] = [];
    let offset = 0;
    for (const [start, end, replacement] of equivalent.sort(([a], [b]) => a - b)) {
      if (start < offset) continue;
      chunks.push(text.slice(offset, start), replacement);
      offset = end;
    }
    normalized = chunks.join("") + text.slice(offset);
  }
  const importsFound = [...imports.values()];
  const shebang = text.startsWith("#!");
  const checksum = operands.length && !diagnostics?.length && sourceShape(text, operands);
  return { semanticHash: digest(normalized), ...(checksum ? { shape: { checksum, operands } } : {}),
    moduleHash: digest([importsFound, workers, unverified, shebang]),
    imports: importsFound, called: [...called].sort(),
    guessCalls: [...called].filter(name => !bound.has(name)).sort(),
    unverified, classes, workers, shebang, script: !ts.isExternalModule(source), augmentation };
}

export function entry(kind: EntryInfo["kind"], label: string, file: string, line: number): EntryInfo {
  return { kind, label, file, line };
}
