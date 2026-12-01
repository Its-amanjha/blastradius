/**
 * Go adapter (contracts C4/C6). Two tiers:
 *   moduleGraph — `go list` inventory: files, packages, in-module imports, test edges;
 *   resolveUses — `brgo` symbol graph: declarations, references, entries, Can't prove.
 *
 * No process is spawned outside core/proc.ts. Every Go command uses goEnv()
 * (`GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly`), and no analysed
 * project code is ever executed. With no usable toolchain the adapter degrades
 * to a read-only import/call scan instead of throwing.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type {
  Adapter,
  AdapterContext,
  FileDiff,
  FileRef,
  TestSelector,
} from "../../core/adapter.js";
import type { ChangedSymbol, Graph, GraphNode } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import { Cache } from "../../core/cache.js";
import {
  brgoCacheDir, brgoInput, cachedHelperHash, callBrgo, ensureBrgo, helperDir,
  type BrgoDeclaration, type BrgoRequest,
} from "./brgo.js";
import { degradedGoGraph } from "./degraded.js";
import { brgoGraph, declarationKind } from "./graph.js";
import { goList, importDir, listSourceKey, packageId, readModule, relPosix, type GoListPackage, type GoListResult, type GoModule } from "./list.js";
import { resolveGo, type GoToolchain } from "./toolchain.js";
import { scanPackages } from "./package-cache.js";

export interface GoAdapterOptions {
  /** Overridable in tests; defaults to %LOCALAPPDATA%\.cache style user bin dir. */
  cacheDir?: string;
  helperDir?: string;
}

const cmp = compareStrings;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function emptyGraph(): Graph {
  return { nodes: [], edges: [], unverified: [] };
}

function fileNode(file: string): GraphNode {
  return { id: file, kind: "file", name: file, language: "go", file, line: 1, granularity: "file" };
}

function packageNode(dir: string): GraphNode {
  return { id: packageId(dir), kind: "package", name: dir, language: "go", file: dir, line: 1, granularity: "package" };
}

/** Read source text for the files we need; a broken/unreadable file is simply absent. */
function textMap(files: FileRef[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of files) {
    try {
      out.set(file.path, readFileSync(file.abs, "utf8"));
    } catch {
      // discovery may list a file that vanished; the graph must survive it
    }
  }
  return out;
}

function fileList(pkg: GoListPackage, root: string): string[] {
  return [...(pkg.GoFiles ?? []), ...(pkg.TestGoFiles ?? []), ...(pkg.XTestGoFiles ?? [])]
    .map((name) => relPosix(root, path.join(pkg.Dir, name)));
}

/** First file/line in `files` that quotes `importPath` (Go imports are string literals). */
function importSite(texts: Map<string, string>, files: string[], importPath: string): { file: string; line: number } | null {
  const needle = `"${importPath}"`;
  const backtick = `\`${importPath}\``;
  for (const file of files) {
    const text = texts.get(file);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if ((lines[i] ?? "").includes(needle) || (lines[i] ?? "").includes(backtick)) return { file, line: i + 1 };
    }
  }
  return null;
}

/** The non-test file whose exported declarations a test file actually calls. */
function testTarget(testText: string, files: string[], texts: Map<string, string>): string | undefined {
  let best: string | undefined;
  let bestScore = 0;
  for (const file of [...files].sort(cmp)) {
    const text = texts.get(file) ?? "";
    const names = new Set<string>();
    for (const match of text.matchAll(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*\(/gm)) names.add(match[1] ?? "");
    let score = 0;
    for (const name of names) {
      score += (testText.match(new RegExp(`\\b${name}\\s*\\(`, "g")) ?? []).length;
    }
    if (score > bestScore) {
      best = file;
      bestScore = score;
    }
  }
  return best ?? files.slice().sort(cmp)[0];
}

/**
 * `go list -e` does not put missing dependencies in the requested `Error`
 * field, so detect a cold cache from its filesystem: an external import whose
 * module host has no entry in GOMODCACHE. No network call is made.
 */
function hasMissingExternal(
  packages: GoListPackage[],
  module: GoModule,
  root: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (existsSync(path.join(root, "vendor"))) return false;
  const external = packages.some((pkg) => (pkg.Imports ?? []).some((imp) =>
    imp !== module.path && !imp.startsWith(`${module.path}/`) && imp.includes("."),
  ));
  if (!external) return false;
  const cache = env.GOMODCACHE ?? path.join(os.homedir(), "go", "pkg", "mod");
  let entries: string[];
  try {
    entries = readdirSync(cache);
  } catch {
    return true;
  }
  return packages.some((pkg) => (pkg.Imports ?? []).some((imp) => {
    if (imp === module.path || imp.startsWith(`${module.path}/`) || !imp.includes(".")) return false;
    const host = imp.split("/")[0] ?? "";
    return !entries.some((entry) => entry.toLowerCase() === host.toLowerCase());
  }));
}

/** Cheap whole-repo graph: file/package nodes, resolved imports, file-level tests edges. */
function moduleGraphFromList(
  root: string,
  goFiles: FileRef[],
  listed: { packages: GoListPackage[]; module: GoModule },
): Graph {
  const nodes: GraphNode[] = [];
  const edges: Graph["edges"] = [];
  const seen = new Set<string>();
  function add(node: GraphNode): void {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  }

  const texts = textMap(goFiles);
  for (const file of goFiles) add(fileNode(file.path));
  const packages = listed.packages;
  const dirOf = new Map<string, string>();
  for (const pkg of packages) {
    const dir = importDir(pkg, listed.module);
    dirOf.set(pkg.ImportPath, dir);
    add(packageNode(dir));
    for (const file of fileList(pkg, root)) add(fileNode(file));
  }

  const packageFiles = new Map<string, string[]>();
  for (const pkg of packages) {
    const dir = importDir(pkg, listed.module);
    const list = packageFiles.get(dir) ?? [];
    list.push(...fileList(pkg, root));
    packageFiles.set(dir, [...new Set(list)].sort(cmp));
  }

  for (const pkg of packages) {
    const dir = importDir(pkg, listed.module);
    const files = packageFiles.get(dir) ?? [];
    for (const imported of pkg.Imports ?? []) {
      const target = dirOf.get(imported);
      if (target === undefined || target === dir) continue;
      // The registration site for an import is the first *production* file
      // that imports it; test files are only a fallback (C6 contract keys).
      const production = files.filter((file) => !file.endsWith("_test.go"));
      const site = importSite(texts, production, imported) ?? importSite(texts, files, imported);
      edges.push({
        from: packageId(dir),
        to: packageId(target),
        kind: "imports",
        confidence: "resolved",
        file: site?.file ?? files[0] ?? path.posix.join(dir, "go.mod"),
        line: site?.line ?? 1,
      });
    }
    for (const testFile of (pkg.TestGoFiles ?? []).map((name) => relPosix(root, path.join(pkg.Dir, name)))) {
      const sourceFiles = (packageFiles.get(dir) ?? []).filter((file) => !file.endsWith("_test.go"));
      const target = testTarget(texts.get(testFile) ?? "", sourceFiles, texts);
      if (!target) continue;
      edges.push({ from: testFile, to: target, kind: "tests", confidence: "resolved", file: testFile, line: 1 });
    }
  }

  nodes.sort((a, b) => cmp(a.id, b.id));
  edges.sort((a, b) =>
    cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind) || cmp(a.file, b.file) || a.line - b.line,
  );
  return { nodes, edges, unverified: [] };
}

/** Files excluded by a build tag are not part of any package inventory. */
function ignoredByBuildTag(root: string, file: string): boolean {
  try {
    const head = readFileSync(path.join(root, ...file.split("/")), "utf8").slice(0, 2048);
    return /\/\/\s*go:build\s+[^\n]*\bignore\b/.test(head) || /\/\/\s*\+build\s+[^\n]*\bignore\b/.test(head);
  } catch {
    return false;
  }
}

/** A package inventory derived from known files when `go list` omits it (Go 1.22 + cold cache). */
function inventoryPackage(root: string, module: GoModule, dir: string, files: string[]): GoListPackage {
  return {
    Dir: dir === "." ? root : path.join(root, ...dir.split("/")),
    ImportPath: dir === "." ? module.path : `${module.path}/${dir}`,
    Name: dir === "." ? (module.path.split("/").pop() ?? "main") : (path.posix.basename(dir) || "main"),
    GoFiles: files.filter((file) => !file.endsWith("_test.go")).map((file) => path.posix.basename(file)),
    TestGoFiles: files.filter((file) => file.endsWith("_test.go")).map((file) => path.posix.basename(file)),
    XTestGoFiles: [],
    Imports: [],
  };
}

/** Packages containing targets/candidates, plus their in-module dependencies for lenient type checking. */
function relevantPackages(
  targets: readonly string[],
  candidates: readonly FileRef[],
  packages: GoListPackage[],
  module: GoModule,
  root: string,
): GoListPackage[] {
  const wantedDirs = new Set<string>();
  for (const target of targets) {
    const base = target.split("#")[0] ?? "";
    if (base.startsWith("pkg:")) wantedDirs.add(base.slice(4));
    else if (base.endsWith(".go")) wantedDirs.add(path.posix.dirname(base));
  }
  for (const candidate of candidates) wantedDirs.add(path.posix.dirname(candidate.path));
  const byDir = new Map<string, GoListPackage>();
  for (const pkg of packages) byDir.set(importDir(pkg, module), pkg);
  // An empty module cache can make `go list -e` omit an in-module package entirely.
  // Fill those gaps from the discovered file inventory so brgo still sees the package.
  const inventory = new Map<string, string[]>();
  const addFile = (file: string): void => {
    if (!file.endsWith(".go") || ignoredByBuildTag(root, file)) return;
    const dir = path.posix.dirname(file);
    const list = inventory.get(dir) ?? [];
    list.push(file);
    inventory.set(dir, list);
  };
  for (const candidate of candidates) addFile(candidate.path);
  for (const target of targets) addFile(target.split("#")[0] ?? "");
  for (const [dir, files] of inventory) {
    if (!byDir.has(dir)) byDir.set(dir, inventoryPackage(root, module, dir, files));
  }
  const moduleImports = new Set(byDir.keys());
  const out = new Map<string, GoListPackage>();
  const visit = (dir: string): void => {
    const pkg = byDir.get(dir);
    if (!pkg || out.has(dir)) return;
    out.set(dir, pkg);
    for (const imported of pkg.Imports ?? []) {
      if (moduleImports.has(imported) && imported !== module.path) {
        visit(importDir(byDir.get(imported) as GoListPackage, module));
      }
    }
  };
  for (const dir of wantedDirs) visit(dir);
  return [...out.values()].sort((a, b) => cmp(a.ImportPath, b.ImportPath));
}

/** Build a C4 request from a map of root-relative path -> exact source text. */
function requestFromTexts(root: string, module: GoModule, texts: Map<string, string>): BrgoRequest {
  const byDir = new Map<string, { regular: string[]; test: string[] }>();
  for (const file of [...texts.keys()].sort(cmp)) {
    const dir = path.posix.dirname(file);
    const entry = byDir.get(dir) ?? { regular: [], test: [] };
    (file.endsWith("_test.go") ? entry.test : entry.regular).push(path.posix.basename(file));
    byDir.set(dir, entry);
  }
  const packages = [...byDir].map(([dir, entry]) => ({
    importPath: dir === "." ? module.path : `${module.path}/${dir}`,
    dir: dir === "." ? root : path.join(root, ...dir.split("/")),
    name: dir === "." ? (module.path.split("/").pop() ?? "main") : (path.posix.basename(dir) || "main"),
    goFiles: entry.regular,
    testGoFiles: entry.test,
    xTestGoFiles: [],
    imports: [],
  }));
  const sources: Record<string, string> = {};
  for (const [file, text] of texts) sources[file] = text;
  return { root, modulePath: module.path, packages, sources };
}

function declarationsOf(response: { packages: Array<{ decls: BrgoDeclaration[] }> }): BrgoDeclaration[] {
  return response.packages.flatMap((pkg) => pkg.decls);
}

/** Map a diff hunk to the innermost top-level declaration containing its start line. */
function hunkDeclaration(decls: BrgoDeclaration[], line: number): BrgoDeclaration | undefined {
  return decls
    .filter((decl) => decl.line <= line && line <= Math.max(decl.endLine, decl.line))
    .sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line) || cmp(a.id, b.id))[0];
}

function readText(root: string, file: string): string | undefined {
  try {
    return readFileSync(path.join(root, file), "utf8");
  } catch {
    return undefined;
  }
}

/** A target id names a Go type declaration when its file contains `type <symbol>`. */
function targetIsType(root: string, target: string): boolean {
  const hash = target.indexOf("#");
  if (hash < 0) return false;
  const file = target.slice(0, hash);
  const symbol = target.slice(hash + 1);
  if (!file.endsWith(".go") || !symbol) return false;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*type\\s+${escaped}\\b`, "m").test(readText(root, file) ?? "");
}

function goConfig(root: string, env: NodeJS.ProcessEnv): { values: unknown[]; cacheable: boolean } {
  const mod = readText(root, "go.mod");
  const values: unknown[] = [mod, ...["go.sum", "vendor/modules.txt"].map(file => readText(root, file))];
  const configHome = process.platform === "win32" ? env.APPDATA : env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  const goenv = env.GOENV && env.GOENV !== "off" ? env.GOENV : configHome && path.join(configHome, "go", "env");
  const envFile = env.GOENV !== "off" && goenv ? path.resolve(root, goenv) : undefined;
  const config = envFile ? readText(path.dirname(envFile), path.basename(envFile)) : undefined;
  values.push(config);
  const setting = env.GOWORK ?? /^GOWORK=(.+)$/m.exec(config ?? "")?.[1]?.trim();
  let work: string | undefined;
  if (setting && setting !== "off" && setting !== "auto") work = setting;
  else if (setting !== "off") {
    for (let dir = root; ; dir = path.dirname(dir)) {
      const file = path.join(dir, "go.work");
      if (existsSync(file)) { work = file; break; }
      if (path.dirname(dir) === dir) break;
    }
  }
  // A workspace or local replacement can change package metadata through
  // files outside this project's inventory.
  const localReplacement = /=>\s+["`]?(?:\.\.?[/\\]|[/\\]|[a-z]:)/i.test(mod ?? "");
  return { values, cacheable: !work && !localReplacement };
}

/** Create a Go adapter bound to a specific environment (tests pass a fresh env object). */
export function createGoAdapter(env: NodeJS.ProcessEnv = process.env, options: GoAdapterOptions = {}): Adapter {
  const cacheDir = options.cacheDir ?? brgoCacheDir();
  const runs = new WeakMap<AdapterContext, {
    cache: Cache;
    resolution?: ReturnType<typeof resolveGo>;
    listed?: GoListResult;
    inventory?: string;
    sourceKey?: string;
    fileHashes?: Map<string, string>;
    inventoryCacheable?: boolean;
    exe?: string;
    helperHash?: string;
  }>();
  function state(ctx: AdapterContext) {
    let run = runs.get(ctx);
    if (!run) {
      run = { cache: ctx.cache ?? Cache.load(ctx.cacheDir) };
      runs.set(ctx, run);
    }
    return run;
  }
  function toolchainFor(ctx?: AdapterContext) {
    if (!ctx) return resolveGo(env);
    const run = state(ctx);
    return run.resolution ??= resolveGo(env, run.cache);
  }
  function listedFor(ctx: AdapterContext, toolchain: GoToolchain, files?: readonly FileRef[]) {
    const run = state(ctx);
    if (files) {
      const config = goConfig(ctx.root, env);
      run.fileHashes = new Map(files.map(file => [file.path, file.hash]));
      const inputFiles = files.map(file => {
        const cached = run.cache.get("go-list-file@1", file.path, file.hash);
        if (typeof cached === "string") return [file.path, cached];
        const source = readText(ctx.root, file.path);
        const key = source === undefined ? file.hash : digest(listSourceKey(source));
        run.cache.set("go-list-file@1", file.path, file.hash, key);
        return [file.path, key];
      }).sort();
      const key = digest([ctx.root, toolchain, Object.entries(env).filter(([name]) =>
        /^(?:GO|CGO|CC$|CXX$)/i.test(name)).sort(), config.values, inputFiles]);
      run.sourceKey = digest([key, files.map(file => [file.path, file.hash]).sort()]);
      if (!config.cacheable || key !== run.inventory) {
        const hit = config.cacheable ? run.cache.get("go-list@1", "workspace", key) as GoListResult | undefined : undefined;
        const result = hit?.ok && Array.isArray(hit.packages) ? hit : goList(ctx.root, toolchain, env, ctx.analysisBudget?.remaining(60_000));
        run.inventoryCacheable = config.cacheable && result.ok && !!result.module &&
          result.packages.length > 0 && !result.packages.some(pkg => pkg.Error);
        if (result !== hit && run.inventoryCacheable) {
          run.cache.set("go-list@1", "workspace", key, result);
          if (!ctx.cache) run.cache.save();
        }
        run.listed = result;
        run.inventory = key;
      }
    }
    return run.listed ?? goList(ctx.root, toolchain, env, ctx.analysisBudget?.remaining(60_000));
  }
  function binary(ctx: AdapterContext, toolchain: GoToolchain) {
    const run = state(ctx);
    return run.exe ??= ensureBrgo(toolchain, options.helperDir ?? helperDir(), cacheDir, env, helperHash(ctx)).exe;
  }
  function helperHash(ctx: AdapterContext): string | undefined {
    const run = state(ctx);
    try {
      return run.helperHash ??= cachedHelperHash(options.helperDir ?? helperDir(), cacheDir);
    } catch {
      return undefined;
    }
  }

  function reusePackageDeclarations(ctx: AdapterContext, toolchain: GoToolchain, exe: string,
    texts: Map<string, string>): BrgoDeclaration[] | undefined {
    const run = state(ctx);
    const { listed, fileHashes } = run;
    const helper = helperHash(ctx);
    const module = listed?.module;
    if (!helper || !run.inventoryCacheable || !listed || !module || !fileHashes) return;
    let packages = listed.packages.filter(pkg => (pkg.GoFiles ?? []).some(name =>
      texts.has(relPosix(ctx.root, path.join(pkg.Dir, name)))));
    const covered = new Set(packages.flatMap(pkg => (pkg.GoFiles ?? []).map(name =>
      relPosix(ctx.root, path.join(pkg.Dir, name)))));
    if ([...texts].some(([file, text]) => !covered.has(file) ||
      fileHashes.get(file) !== createHash("sha1").update(text).digest("hex"))) return;
    const scope = run.inventory && run.cache.get("go-scan-scope@1", "worktree", run.inventory);
    if (Array.isArray(scope) && packages.every(pkg => scope.includes(pkg.ImportPath))) {
      packages = listed.packages.filter(pkg => scope.includes(pkg.ImportPath));
    } else {
      const internal = new Set(listed.packages.map(pkg => pkg.ImportPath));
      if (packages.some(pkg => [...(pkg.Imports ?? []), ...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])]
        .some(name => name !== pkg.ImportPath && internal.has(name)))) return;
    }
    // Declarations are available now. A later symbol query can reuse the
    // reference facts if its package and dependency closure match this scan.
    try {
      const result = scanPackages(exe, {
        root: ctx.root, modulePath: module.path, packages: packages.map(pkg => brgoInput(pkg, module.path)),
      }, packages, fileHashes, run.cache, digest([helper, toolchain.version]), env, digest, ctx.analysisBudget?.remaining(120_000));
      return declarationsOf(result).filter(decl => texts.has(decl.file));
    } catch {
      return undefined;
    }
  }

  function symbolGraph(
    targets: readonly string[],
    candidates: readonly FileRef[],
    ctx: AdapterContext,
    toolchain: GoToolchain,
  ): Graph {
    const listed = listedFor(ctx, toolchain);
    const module = listed.module;
    if (!listed.ok || !module || listed.packages.length === 0) return emptyGraph();
    const packages = relevantPackages(targets, candidates, listed.packages, module, ctx.root);
    if (packages.length === 0) return emptyGraph();
    const run = state(ctx);
    const hash = helperHash(ctx);
    const signatureTypes = targets.some((target) => targetIsType(ctx.root, target));
    const cacheKey = !ctx.historicalSources && hash && run.inventoryCacheable && digest([run.sourceKey, hash]);
    const candidatePaths = [...new Set(candidates.map((candidate) => candidate.path))].sort(cmp);
    const requestKey = digest([...packages.map((pkg) => pkg.ImportPath), signatureTypes ? "types" : "body", candidatePaths]);
    const saved = cacheKey ? run.cache.get("go-symbols@2", "workspace", cacheKey) as Record<string, Graph> | undefined : undefined;
    const hit = saved?.[requestKey];
    if (hit && Array.isArray(hit.nodes) && Array.isArray(hit.edges) && Array.isArray(hit.unverified)) return hit;
    let exe: string;
    try {
      exe = binary(ctx, toolchain);
    } catch (error) {
      ctx.warn(`brgo unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return emptyGraph();
    }
    const historical = ctx.historicalSources;
    const input = packages.map(pkg => brgoInput(pkg, module.path));
    if (historical) {
      for (const overlay of requestFromTexts(ctx.root, module, new Map(Object.entries(historical))).packages) {
        const known = input.find(pkg => pkg.importPath === overlay.importPath);
        if (!known) { input.push(overlay); continue; }
        known.goFiles = [...new Set([...known.goFiles, ...overlay.goFiles])];
        known.testGoFiles = [...new Set([...known.testGoFiles,
          ...overlay.testGoFiles.filter(file => !known.xTestGoFiles.includes(file))])];
      }
      for (const pkg of input) {
        const keep = (name: string) => !ctx.historicalExcluded?.has(relPosix(ctx.root, path.join(pkg.dir, name)));
        pkg.goFiles = pkg.goFiles.filter(keep);
        pkg.testGoFiles = pkg.testGoFiles.filter(keep);
        pkg.xTestGoFiles = pkg.xTestGoFiles.filter(keep);
      }
    }
    const request: BrgoRequest = { root: ctx.root, modulePath: module.path, packages: input, signatureTypes,
      ...(historical ? { sources: historical } : {}) };
    try {
      const response = !historical && hash && run.inventoryCacheable && run.fileHashes ?
        scanPackages(exe, request, packages, run.fileHashes, run.cache, digest([hash, toolchain.version]), env, digest, ctx.analysisBudget?.remaining(120_000)) :
        callBrgo(exe, request, env, ctx.analysisBudget?.remaining(120_000));
      const scanned = brgoGraph(ctx.root, response, packages, module);
      // A dynamic site in a package that cannot reach the change is noise: report only
      // sites inside this run's candidate files.
      const graph = candidatePaths.length === 0
        ? scanned
        : { ...scanned, unverified: scanned.unverified.filter((site) => candidatePaths.includes(site.file)) };
      if (cacheKey) {
        if (run.inventory) {
          const scope = run.cache.get("go-scan-scope@1", "worktree", run.inventory);
          if (!Array.isArray(scope) || scope.length < packages.length) {
            run.cache.set("go-scan-scope@1", "worktree", run.inventory, packages.map(pkg => pkg.ImportPath));
          }
        }
        const results = { ...saved, [requestKey]: graph };
        for (const key of Object.keys(results).slice(0, -8)) delete results[key];
        run.cache.set("go-symbols@2", "workspace", cacheKey, results);
        if (!ctx.cache) run.cache.save();
      }
      return graph;
    } catch (error) {
      if (ctx.analysisBudget && !ctx.analysisBudget.checkpoint()) ctx.analysisBudget.omit(candidates.map(file => file.path));
      else ctx.warn(`brgo analysis failed: ${error instanceof Error ? error.message : String(error)}`);
      return emptyGraph();
    }
  }

  return {
    id: "go",
    claims: (p) => p.endsWith(".go"),
    async capabilities(ctx) {
      const { toolchain, notes } = toolchainFor(ctx);
      if (!toolchain) {
        return {
          fidelity: "low",
          toolchain: null,
          available: false,
          degradedReason: `go unavailable (${notes.join("; ")}). Install Go 1.21+ or set BLASTRADIUS_GO. Parse-only fallback will be used.`,
        };
      }
      return {
        fidelity: "high",
        toolchain: `${toolchain.version} (${toolchain.exe})`,
        available: true,
        degradedReason: toolchain.onPath ? null : `go is not on PATH; using ${toolchain.exe}. Add its folder to PATH to silence this.`,
      };
    },
    async moduleGraph(files, ctx) {
      const goFiles = files.filter((file) => file.path.endsWith(".go"));
      const { toolchain } = toolchainFor(ctx);
      if (!toolchain) return degradedGoGraph(ctx.root, goFiles, ctx.warn, ctx.analysisBudget);
      if (ctx.allSymbols && !readModule(ctx.root)) {
        const graph = degradedGoGraph(ctx.root, goFiles, ctx.warn, ctx.analysisBudget);
        ctx.warn("module cache cold; external packages not analysed");
        return graph;
      }
      const listed = listedFor(ctx, toolchain, goFiles);
      if (!listed.ok || !listed.module || listed.packages.length === 0) {
        const graph = degradedGoGraph(ctx.root, goFiles, ctx.warn, ctx.analysisBudget);
        // Go is present but its inventory is empty (cold cache / old toolchain): keep the
        // graph and still report the reason instead of blaming a missing toolchain.
        ctx.warn("module cache cold; external packages not analysed");
        return graph;
      }
      if (listed.packages.some(pkg => pkg.Error !== undefined) ||
        hasMissingExternal(listed.packages, listed.module, ctx.root, env)) {
        ctx.warn("module cache cold; external packages not analysed");
      }
      const run = state(ctx);
      const key = run.inventoryCacheable ? run.sourceKey : undefined;
      const prior = key ? run.cache.get("go-modules@1", "workspace", key) as Graph | undefined : undefined;
      if (prior && Array.isArray(prior.nodes) && Array.isArray(prior.edges) && Array.isArray(prior.unverified)) return prior;
      const graph = moduleGraphFromList(ctx.root, goFiles, { packages: listed.packages, module: listed.module });
      if (key) {
        run.cache.set("go-modules@1", "workspace", key, graph);
        if (!ctx.cache) run.cache.save();
      }
      return graph;
    },
    async resolveUses(targets, candidates, ctx) {
      const { toolchain } = toolchainFor(ctx);
      if (!toolchain || ctx.allSymbols && !readModule(ctx.root)) return emptyGraph();
      return symbolGraph(targets, candidates, ctx, toolchain);
    },
    async changedSymbols(diffs, ctx) {
      if (diffs.length === 0) return [];
      const { toolchain } = toolchainFor(ctx);
      const module = readModule(ctx.root);
      if (!toolchain || !module) return [];

      const newTexts = new Map<string, string>();
      const oldTexts = new Map<string, string>();
      for (const diff of diffs) {
        const file = diff.status === "deleted" ? (diff.oldFile ?? diff.file) : diff.file;
        const text = diff.status === "deleted" ? undefined : readText(ctx.root, file);
        if (text !== undefined) newTexts.set(file, text);
        if (diff.oldText !== undefined) oldTexts.set(file, diff.oldText);
      }
      if (!newTexts.size && !oldTexts.size) return [];
      const run = state(ctx);
      const helper = helperHash(ctx);
      const changeKey = digest([module.path, toolchain, helper, diffs, [...newTexts]]);
      const hit = run.cache.get("go-changes@2", "worktree", changeKey);
      if (Array.isArray(hit)) return hit as ChangedSymbol[];

      let exe: string;
      try {
        exe = binary(ctx, toolchain);
      } catch {
        return [];
      }
      let current: BrgoDeclaration[];
      let previous: BrgoDeclaration[];
      try {
        current = !newTexts.size ? [] : reusePackageDeclarations(ctx, toolchain, exe, newTexts) ??
          declarationsOf(callBrgo(exe, requestFromTexts(ctx.root, module, newTexts), env));
        const history = digest([ctx.root, module.path, toolchain, helper, [...oldTexts]]);
        const saved = run.cache.get("go-old-declarations@1", "revision", history);
        previous = Array.isArray(saved) ? saved as BrgoDeclaration[] :
          oldTexts.size ? declarationsOf(callBrgo(exe, requestFromTexts(ctx.root, module, oldTexts), env)) : [];
        if (!Array.isArray(saved)) run.cache.set("go-old-declarations@1", "revision", history, previous);
      } catch {
        return [];
      }
      const previousBySignature = new Map(previous.map((decl) => [decl.id, decl.signature]));
      const currentById = new Set(current.map(decl => decl.id));

      const out = new Map<string, ChangedSymbol>();
      const strength: Record<ChangedSymbol["changeType"], number> = { body: 1, signature: 2, added: 3, deleted: 4, removed: 4 };
      for (const diff of diffs) {
        const file = diff.status === "deleted" ? (diff.oldFile ?? diff.file) : diff.file;
        const hunks = diff.hunks.length > 0
          ? diff.hunks
          : [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }];
        for (const hunk of hunks) for (const oldSide of [false, true]) {
          if (oldSide && !hunk.oldLines || !oldSide && !hunk.newLines) continue;
          const removed = oldSide;
          const start = removed ? hunk.oldStart : hunk.newStart;
          // A pure deletion no longer exists in the new text: match the hunk to the
          // declaration in the old text (from diff.oldText, parsed through brgo's sources).
          const decls = (diff.status === "deleted" || removed ? previous : current).filter(
            (decl) => decl.file === file,
          );
          const atStart = hunkDeclaration(decls, start);
          const matched = new Set(atStart ? [atStart] : []);
          if (oldSide) for (const item of decls) {
            if (!currentById.has(item.id) && item.line >= start && item.line < start + hunk.oldLines) matched.add(item);
          }
          for (const decl of matched) {
            if (oldSide && hunk.newLines && currentById.has(decl.id)) continue;
            let changeType: ChangedSymbol["changeType"];
            if (diff.status === "added") changeType = "added";
            else if (diff.status === "deleted" || removed && !currentById.has(decl.id)) changeType = "removed";
            else if (!previousBySignature.has(decl.id)) changeType = "added";
            else if (previousBySignature.get(decl.id) !== decl.signature) changeType = "signature";
            else changeType = "body";
            const text = (diff.status === "deleted" || removed ? oldTexts : newTexts).get(file);
            const hunkRange: [number, number] = [
              start,
              start + Math.max((oldSide ? hunk.oldLines : hunk.newLines) - 1, 0),
            ];
            const previousEntry = out.get(decl.id);
            if (previousEntry) {
              if (strength[changeType] > strength[previousEntry.changeType]) previousEntry.changeType = changeType;
              if (!previousEntry.hunks.some(([from, to]) => from === hunkRange[0] && to === hunkRange[1])) {
                previousEntry.hunks.push(hunkRange);
                previousEntry.hunks.sort((a, b) => a[0] - b[0]);
              }
              continue;
            }
            out.set(decl.id, {
              id: decl.id,
              file: decl.file,
              line: decl.line,
              symbol: decl.name,
              kind: declarationKind(decl, text),
              language: "go",
              exported: decl.exported,
              changeType,
              hunks: [hunkRange],
            });
          }
        }
      }
      const sorted = [...out.values()].sort((a, b) =>
        cmp(a.file, b.file) || a.line - b.line || cmp(a.id, b.id));
      run.cache.set("go-changes@2", "worktree", changeKey, sorted);
      if (!ctx.cache) run.cache.save();
      return sorted;
    },
    async testSelector(): Promise<TestSelector> {
      return {
        isTestFile: (p) => p.endsWith("_test.go"),
        plan: async () => [],
      };
    },
  };
}

/** Shared adapter instance (the registry's M1 entry point). */
export const goAdapter: Adapter = createGoAdapter();
