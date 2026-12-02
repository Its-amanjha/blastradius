/**
 * Go adapter (contracts C4/C6). Two tiers:
 *   moduleGraph — `go list` inventory: files, packages, in-module imports, test edges;
 *   resolveUses — `brgo` symbol graph: declarations, references, entries, Can't prove.
 *
 * Layout support (C4): one module at the root, a `go.work` workspace (its `use` list),
 * several modules below the root, or no `go.mod` at all. Every layout either produces
 * links or one warning line that says exactly why it could not.
 *
 * No process is spawned outside core/proc.ts. Every Go command uses goEnv()
 * (`GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly`), and no analysed
 * project code is ever executed. With no usable toolchain the adapter degrades
 * to a read-only import/call scan instead of throwing.
 */

import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readdirSync, readSync } from "node:fs";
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
import {
  goListIn, importDir, listSourceKey, moduleDir, packageId, readModule, relPosix,
  type GoListPackage, type GoListResult, type GoModule,
} from "./list.js";
import { resolveGo, type GoToolchain } from "./toolchain.js";
import { scanPackages } from "./package-cache.js";
import {
  describeModules, dirOfFile, discoverLayout, moduleForFile, routeDir, routeImport,
  type GoLayout,
} from "./workspace.js";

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
 * field, so detect a cold cache from its filesystem: an import that belongs to
 * no module of this project and whose module host has no GOMODCACHE entry.
 * No network call is made.
 */
function hasMissingExternal(
  entries: readonly PackageEntry[],
  layout: GoLayout,
  root: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (layout.modules.some((module) => pathExists(path.join(module.root, "vendor"))) ||
    pathExists(path.join(root, "vendor"))) return false;
  const external = new Set<string>();
  for (const { pkg } of entries) {
    for (const imp of pkg.Imports ?? []) {
      if (routeImport(layout, imp) || !imp.includes(".")) continue;
      external.add(imp);
    }
  }
  if (external.size === 0) return false;
  const cache = env.GOMODCACHE ?? path.join(os.homedir(), "go", "pkg", "mod");
  let cached: string[];
  try {
    cached = readdirSync(cache);
  } catch {
    return true;
  }
  return [...external].some((imp) => {
    const host = imp.split("/")[0] ?? "";
    return !cached.some((entry) => entry.toLowerCase() === host.toLowerCase());
  });
}

/** `go list -e` also reports patterns and directories with no buildable files. */
function concretePackage(pkg: GoListPackage): boolean {
  if (!pkg.ImportPath || pkg.ImportPath.includes("...")) return false;
  if (pkg.Error !== undefined && !pkg.Dir) return false;
  const files = [...(pkg.GoFiles ?? []), ...(pkg.TestGoFiles ?? []), ...(pkg.XTestGoFiles ?? [])];
  return files.length > 0;
}

function pathExists(p: string): boolean {
  try {
    readdirSync(p);
    return true;
  } catch {
    return false;
  }
}

interface PackageEntry {
  pkg: GoListPackage;
  module: GoModule;
}

/** Cheap whole-repo graph: file/package nodes, resolved imports, file-level tests edges. */
function moduleGraphFromList(
  root: string,
  goFiles: FileRef[],
  entries: readonly PackageEntry[],
  layout: GoLayout,
): Graph {
  const nodes: GraphNode[] = [];
  const edges: Graph["edges"] = [];
  const seen = new Set<string>();
  function add(node: GraphNode): void {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  }

  // Only the files of the listed packages are read: on a tree whose root has no `go.mod`
  // most Go files are not in any analysed module and are parsed separately.
  const refs = new Map(goFiles.map((file) => [file.path, file]));
  const texts = new Map<string, string>();
  const readTexts = (files: readonly string[]): void => {
    for (const file of files) {
      if (texts.has(file)) continue;
      const ref = refs.get(file);
      if (!ref) continue;
      try {
        texts.set(file, readFileSync(ref.abs, "utf8"));
      } catch {
        // discovery may list a file that vanished; the graph must survive it
      }
    }
  };
  for (const file of goFiles) add(fileNode(file.path));

  const dirOfImport = new Map<string, string>();
  for (const { pkg, module } of entries) dirOfImport.set(pkg.ImportPath, importDir(pkg, module));

  const packageFiles = new Map<string, string[]>();
  for (const { pkg, module } of entries) {
    const dir = importDir(pkg, module);
    add(packageNode(dir));
    const list = packageFiles.get(dir) ?? [];
    list.push(...fileList(pkg, root));
    packageFiles.set(dir, [...new Set(list)].sort(cmp));
  }

  for (const { pkg, module } of entries) {
    const dir = importDir(pkg, module);
    const files = packageFiles.get(dir) ?? [];
    readTexts(files);
    for (const imported of pkg.Imports ?? []) {
      const target = importTargetDir(layout, imported, dirOfImport);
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

/** Project directory a package import resolves to: module path, local replace, or listed package. */
function importTargetDir(layout: GoLayout, importPath: string, listed: ReadonlyMap<string, string>): string | undefined {
  const route = routeImport(layout, importPath);
  if (route) return routeDir(route);
  return listed.get(importPath);
}

/** The first bytes of a file: build-tag comments live above the package clause. */
function headText(abs: string, bytes = 2048): string {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r");
    const buffer = Buffer.allocUnsafe(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the read already happened */ }
    }
  }
}

/** Files excluded by a build tag are not part of any package inventory. */
function ignoredByBuildTag(root: string, file: string, seen?: Map<string, boolean>): boolean {
  const cached = seen?.get(file);
  if (cached !== undefined) return cached;
  const head = headText(path.join(root, ...file.split("/")));
  const result = /\/\/\s*go:build\s+[^\n]*\bignore\b/.test(head) || /\/\/\s*\+build\s+[^\n]*\bignore\b/.test(head);
  seen?.set(file, result);
  return result;
}

/** A package inventory derived from known files when `go list` omits it (Go 1.22 + cold cache). */
function inventoryPackage(root: string, module: GoModule, dir: string, files: string[]): GoListPackage {
  const rel = module.dir === "" ? (dir === "." ? "" : dir) : dir === module.dir ? "" : dir.slice(module.dir.length + 1);
  const name = rel === "" ? (module.path.split("/").pop() ?? "main") : (path.posix.basename(rel) || "main");
  return {
    Dir: dir === "." ? root : path.join(root, ...dir.split("/")),
    ImportPath: rel === "" ? module.path : `${module.path}/${rel}`,
    Name: name || "main",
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
  entries: readonly PackageEntry[],
  layout: GoLayout,
  root: string,
): PackageEntry[] {
  const wantedDirs = new Set<string>();
  const targetDirs = new Set<string>();
  for (const target of targets) {
    const base = target.split("#")[0] ?? "";
    if (base.startsWith("pkg:")) targetDirs.add(base.slice(4));
    else if (base.endsWith(".go")) targetDirs.add(path.posix.dirname(base));
  }
  for (const dir of targetDirs) wantedDirs.add(dir);
  // Every candidate directory is part of the answer: `resolveUses` is asked for the symbol
  // graph of all discovered files (map mode, and the declarations a change is compared to),
  // not only for the ones that depend on the target.
  for (const candidate of candidates) wantedDirs.add(path.posix.dirname(candidate.path));
  const byDir = new Map<string, PackageEntry>();
  for (const entry of entries) byDir.set(importDir(entry.pkg, entry.module), entry);
  // Test imports widen the scan without claiming that an import alone runs a
  // changed symbol. The helper still has to find a reference from a test.
  const dirsByImport = new Map(entries.map(({pkg, module}) => [pkg.ImportPath, importDir(pkg, module)]));
  const dependencyDir = (imported: string) => importTargetDir(layout, imported, dirsByImport);
  if (targetDirs.size) {
    const reverse = new Map<string, string[]>();
    for (const [dir, entry] of byDir) {
      for (const imported of entry.pkg.Imports ?? []) {
        const dependency = dependencyDir(imported);
        if (dependency === undefined) continue;
        const importers = reverse.get(dependency) ?? [];
        importers.push(dir);
        reverse.set(dependency, importers);
      }
    }
    const reachable = new Set(targetDirs);
    for (const dir of reachable) for (const importer of reverse.get(dir) ?? []) reachable.add(importer);
    for (const [dir, {pkg}] of byDir) {
      const imports = [...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])];
      if (imports.some(imported => {
        const dependency = dependencyDir(imported);
        return dependency !== undefined && reachable.has(dependency);
      })) wantedDirs.add(dir);
    }
  }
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
    if (byDir.has(dir)) continue;
    // A directory outside every module is not part of any typed package: it is
    // covered by the parse-only graph, never by a synthetic package of another module.
    const module = moduleForFile(layout, `${dir}/x.go`);
    if (!module) continue;
    byDir.set(dir, { pkg: inventoryPackage(root, module, dir, files), module });
  }
  const out = new Map<string, PackageEntry>();
  const visit = (dir: string): void => {
    const entry = byDir.get(dir);
    if (!entry || out.has(dir)) return;
    out.set(dir, entry);
    for (const imported of [...(entry.pkg.Imports ?? []), ...(entry.pkg.TestImports ?? []), ...(entry.pkg.XTestImports ?? [])]) {
      const dependency = dependencyDir(imported);
      if (dependency !== undefined) visit(dependency);
    }
  };
  for (const dir of wantedDirs) visit(dir);
  return [...out.values()].sort((a, b) => cmp(a.pkg.ImportPath, b.pkg.ImportPath));
}

/** Build a C4 request from a map of project-relative path -> exact source text. */
function requestFromTexts(root: string, module: GoModule, texts: Map<string, string>): BrgoRequest {
  const byDir = new Map<string, { regular: string[]; test: string[] }>();
  for (const file of [...texts.keys()].sort(cmp)) {
    const dir = path.posix.dirname(file);
    const entry = byDir.get(dir) ?? { regular: [], test: [] };
    (file.endsWith("_test.go") ? entry.test : entry.regular).push(path.posix.basename(file));
    byDir.set(dir, entry);
  }
  const packages = [...byDir].map(([dir, entry]) => {
    const rel = module.dir === "" ? (dir === "." ? "" : dir) : dir === module.dir ? "" : dir.slice(module.dir.length + 1);
    return {
      importPath: rel === "" ? module.path : `${module.path}/${rel}`,
      dir: dir === "." ? root : path.join(root, ...dir.split("/")),
      name: rel === "" ? (module.path.split("/").pop() ?? "main") : (path.posix.basename(rel) || "main"),
      goFiles: entry.regular,
      testGoFiles: entry.test,
      xTestGoFiles: [],
      imports: [],
    };
  });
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

/** Go's own environment variables can change `go list` output; they belong in its cache key. */
function envFingerprint(env: NodeJS.ProcessEnv): unknown {
  return Object.entries(env).filter(([name]) => /^(?:GO|CGO|CC$|CXX$)/i.test(name)).sort();
}

/** The module cache changes what `go list` can resolve, but is outside the project. */
function moduleCacheStamp(env: NodeJS.ProcessEnv): string {
  const cache = env.GOMODCACHE ?? path.join(os.homedir(), "go", "pkg", "mod");
  try {
    const entries = readdirSync(cache).sort();
    return digest([cache, entries.length, entries.slice(0, 64)]);
  } catch {
    return digest([cache, "absent"]);
  }
}

interface ListedModule {
  module: GoModule;
  result: GoListResult;
}

interface GoInventory {
  layout: GoLayout;
  lists: ListedModule[];
  entries: PackageEntry[];
  modules: GoModule[];
  /** Modules whose packages came from the source because `go list` returned no files. */
  parsed: Array<{ module: GoModule; error: string }>;
  /** Modules whose `go list` failed; their files fall back to parsing. */
  failed: Array<{ module: GoModule; error: string }>;
  ok: boolean;
  ms: number;
  key: string;
  cacheable: boolean;
}

/** Create a Go adapter bound to a specific environment (tests pass a fresh env object). */
export function createGoAdapter(env: NodeJS.ProcessEnv = process.env, options: GoAdapterOptions = {}): Adapter {
  const cacheDir = options.cacheDir ?? brgoCacheDir();
  const runs = new WeakMap<AdapterContext, {
    cache: Cache;
    resolution?: ReturnType<typeof resolveGo>;
    layout?: GoLayout;
    inventory?: GoInventory;
    sourceKey?: string;
    fileHashes?: Map<string, string>;
    inventoryCacheable?: boolean;
    exe?: string;
    helperHash?: string;
    warned?: Set<string>;
    /** Build-tag check per file, so one run reads each file head at most once. */
    ignored?: Map<string, boolean>;
  }>();
  function state(ctx: AdapterContext) {
    let run = runs.get(ctx);
    if (!run) {
      run = { cache: ctx.cache ?? Cache.load(ctx.cacheDir) };
      runs.set(ctx, run);
    }
    return run;
  }
  /** One warning line per distinct message per run: `map` asks per file. */
  function warnOnce(ctx: AdapterContext, message: string): void {
    if (!message) return;
    const run = state(ctx);
    run.warned ??= new Set<string>();
    if (run.warned.has(message)) return;
    run.warned.add(message);
    ctx.warn(message);
  }
  function toolchainFor(ctx?: AdapterContext) {
    if (!ctx) return resolveGo(env);
    const run = state(ctx);
    return run.resolution ??= resolveGo(env, run.cache);
  }

  /** The module layout for this run; the file list is optional (moduleGraph supplies it). */
  function layoutFor(ctx: AdapterContext, files?: readonly FileRef[]): GoLayout {
    const run = state(ctx);
    if (run.layout) return run.layout;
    // The common case (a `go.mod` or a usable `go.work` at the root) is answered from two
    // stats. Only when neither exists does the module scan need its own bounded walk: `go.mod`
    // is not a Go file, so the adapter's file list never contains it.
    const paths = files?.map((file) => file.path) ?? [];
    const quick = discoverLayout(ctx.root, paths, env);
    run.layout = quick.kind === "none"
      ? discoverLayout(ctx.root, [...paths, ...walkGoMods(ctx.root)], env)
      : quick;
    return run.layout;
  }

  function fileKeys(ctx: AdapterContext, files: readonly FileRef[]): string[][] {
    const run = state(ctx);
    return files.map((file) => {
      const cached = run.cache.get("go-list-file@1", file.path, file.hash);
      if (typeof cached === "string") return [file.path, cached];
      const source = readText(ctx.root, file.path);
      const key = source === undefined ? file.hash : digest(listSourceKey(source));
      run.cache.set("go-list-file@1", file.path, file.hash, key);
      return [file.path, key];
    }).sort((a, b) => cmp(a[0] ?? "", b[0] ?? ""));
  }

  /** One inventory for every module of this project. */
  function inventoryFor(ctx: AdapterContext, toolchain: GoToolchain, files: readonly FileRef[]): GoInventory {
    const run = state(ctx);
    if (run.inventory) return run.inventory;
    const layout = layoutFor(ctx, files);
    // Only files that belong to an analysed module can influence its `go list` key; on a
    // tree without a root `go.mod` most files belong to none and are not read here.
    const owned = files.filter((file) => moduleForFile(layout, file.path) !== null);
    const keys = fileKeys(ctx, owned);
    run.fileHashes = new Map(owned.map((file) => [file.path, file.hash]));
    const perModule = layout.modules.map((module) => {
      const own = keys.filter(([file]) => module.dir === "" || file === `${module.dir}/go.mod` ||
        (file ?? "").startsWith(`${module.dir}/`));
      const text = [readText(module.root, "go.mod"), readText(module.root, "go.sum"),
        readText(module.root, "vendor/modules.txt")];
      const key = digest([toolchain.version, module.path, module.dir, envFingerprint(env),
        moduleCacheStamp(env), text, own]);
      return { module, key };
    });
    run.sourceKey = digest(perModule.map(({ module, key }) => [module.dir, key]));

    const begun = performance.now();
    const lists: ListedModule[] = [];
    const failed: GoInventory["failed"] = [];
    let cacheable = layout.kind === "workspace" || layout.kind === "modules" || layout.kind === "module";
    const cacheKey = (module: GoModule, key: string) => run.cache.get("go-list@2", module.root, key) as GoListResult | undefined;

    if (layout.kind === "workspace" && layout.workRoot) {
      const cached = perModule.map(({ module, key }) => cacheKey(module, key));
      if (cached.every((hit) => hit && Array.isArray(hit.packages))) {
        perModule.forEach(({ module }, index) => {
          const result = cached[index] as GoListResult;
          lists.push({ module, result });
          if (!result.ok) failed.push({ module, error: result.error ?? "go list failed" });
        });
      } else {
        const patterns = perModule.map(({ module }) => `${module.path}/...`).sort(cmp);
        const combined = goListIn(layout.workRoot, patterns, toolchain, env, ctx.analysisBudget?.remaining(60_000));
        combined.packages = combined.packages.filter(concretePackage);
        for (const { module, key } of perModule) {
          const packages = combined.packages.filter((pkg) => {
            const route = routeImport(layout, pkg.ImportPath);
            return route?.module.root === module.root;
          });
          const result: GoListResult = { ...combined, module, ok: combined.ok && packages.length > 0, packages,
            error: combined.error ?? (packages.length === 0 ? "no packages matched" : undefined) };
          run.cache.set("go-list@2", module.root, key, result);
          if (!result.ok) failed.push({ module, error: result.error ?? "go list failed" });
          lists.push({ module, result });
        }
        if (!ctx.cache) run.cache.save();
      }
    } else {
      for (const { module, key } of perModule) {
        const hit = cacheKey(module, key);
        // A cached success with no packages cannot be an inventory: run `go list` again.
        if (hit && Array.isArray(hit.packages) && (hit.ok ? hit.packages.length > 0 : true)) {
          lists.push({ module, result: hit });
          if (!hit.ok) failed.push({ module, error: hit.error ?? "go list failed" });
          continue;
        }
        const listed = goListIn(module.root, ["./..."], toolchain, env, ctx.analysisBudget?.remaining(60_000));
        const packages = listed.packages.filter(concretePackage);
        // Packages that name no files cannot be analysed (a dependency lookup was refused);
        // record that as a failure so the next run does not pay for `go list` again.
        const empty = listed.ok && packages.length === 0;
        const withModule: GoListResult = {
          ...listed, module, packages,
          ok: listed.ok && packages.length > 0,
          error: empty
            ? (listed.packages[0]?.Error?.Err ?? listed.error ?? "no package files could be loaded")
            : listed.error,
        };
        lists.push({ module, result: withModule });
        // Cache the outcome either way: a module whose dependencies are missing under
        // GOPROXY=off costs seconds to fail, and the module-cache stamp in the key
        // invalidates this entry as soon as that cache changes.
        run.cache.set("go-list@2", module.root, key, withModule);
        if (!withModule.ok) failed.push({ module, error: withModule.error ?? "go list failed" });
      }
      if (!ctx.cache) run.cache.save();
    }

    const entries: PackageEntry[] = [];
    const parsed: Array<{ module: GoModule; error: string }> = [];
    for (const list of lists) {
      const concrete = list.result.packages.filter(concretePackage);
      for (const pkg of concrete) entries.push({ pkg, module: list.module });
      if (concrete.length > 0) continue;
      // `go list` can name a module's packages but give none of them any files (a dependency
      // lookup is disabled under GOPROXY=off). Build the inventory from the discovered files
      // instead of claiming the module has nothing: in-module imports still type-check.
      const own = files.filter((file) => moduleForFile(layout, file.path)?.root === list.module.root &&
        file.path.endsWith(".go") && !ignoredByBuildTag(ctx.root, file.path, run.ignored ??= new Map()));
      if (own.length === 0) continue;
      const byDir = new Map<string, string[]>();
      for (const file of own) {
        const dir = path.posix.dirname(file.path);
        const group = byDir.get(dir) ?? [];
        group.push(file.path);
        byDir.set(dir, group);
      }
      for (const [dir, group] of byDir) {
        entries.push({ pkg: inventoryPackage(ctx.root, list.module, dir, group), module: list.module });
      }
      const detail = list.result.error ?? list.result.packages[0]?.Error?.Err ?? "no package files could be loaded";
      parsed.push({ module: list.module, error: detail });
    }
    // A module whose packages were read from the source is analysed, not failed.
    for (const entry of parsed) {
      const index = failed.findIndex((item) => item.module.root === entry.module.root);
      if (index >= 0) failed.splice(index, 1);
    }
    run.inventoryCacheable = cacheable && entries.length > 0 && failed.length === 0;
    run.inventory = {
      layout, lists, entries, modules: layout.modules, failed, parsed,
      ok: entries.length > 0, ms: performance.now() - begun,
      key: run.sourceKey ?? "", cacheable,
    };
    return run.inventory;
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

  /** Reuse a package scan already cached from the module graph stage. */
  function reusePackageDeclarations(ctx: AdapterContext, toolchain: GoToolchain, exe: string,
    texts: Map<string, string>): BrgoDeclaration[] | undefined {
    const run = state(ctx);
    const { inventory, fileHashes } = run;
    const helper = helperHash(ctx);
    if (!helper || !run.inventoryCacheable || !inventory || !fileHashes || inventory.entries.length === 0) return;
    const module = moduleForFile(inventory.layout, [...texts.keys()][0] ?? "");
    if (!module) return;
    let packages = inventory.entries
      .filter((entry) => entry.module.root === module.root)
      .map((entry) => entry.pkg)
      .filter((pkg) => (pkg.GoFiles ?? []).some((name) =>
        texts.has(relPosix(ctx.root, path.join(pkg.Dir, name)))));
    if (packages.length === 0) return;
    const covered = new Set(packages.flatMap((pkg) => (pkg.GoFiles ?? []).map((name) =>
      relPosix(ctx.root, path.join(pkg.Dir, name)))));
    if ([...texts].some(([file, text]) => !covered.has(file) ||
      fileHashes.get(file) !== createHash("sha1").update(text).digest("hex"))) return;
    const scope = inventory.key ? run.cache.get("go-scan-scope@1", "worktree", inventory.key) : undefined;
    if (Array.isArray(scope) && packages.every((pkg) => scope.includes(pkg.ImportPath))) {
      packages = inventory.entries.filter((entry) => entry.module.root === module.root)
        .map((entry) => entry.pkg).filter((pkg) => scope.includes(pkg.ImportPath));
    } else {
      const internal = new Set(inventory.entries.map((entry) => entry.pkg.ImportPath));
      if (packages.some((pkg) => [...(pkg.Imports ?? []), ...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])]
        .some((name) => name !== pkg.ImportPath && internal.has(name)))) return;
    }
    try {
      const routes = importPrefixes(inventory.layout);
      const result = scanPackages(exe, {
        root: ctx.root, modulePath: module.path, modulePaths: [...routes],
        packages: packages.map((pkg) => brgoInput(pkg, routes)),
      }, packages, fileHashes, run.cache, digest([helper, toolchain.version]), env, digest, ctx.analysisBudget?.remaining(120_000));
      return declarationsOf(result).filter((decl) => texts.has(decl.file));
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
    const inventory = inventoryFor(ctx, toolchain, candidates);
    if (!inventory.ok) return emptyGraph();
    const packages = relevantPackages(targets, candidates, inventory.entries, inventory.layout, ctx.root);
    if (packages.length === 0) return emptyGraph();
    const run = state(ctx);
    const hash = helperHash(ctx);
    const signatureTypes = targets.some((target) => targetIsType(ctx.root, target));
    const cacheKey = !ctx.historicalSources && hash && run.inventoryCacheable && digest([run.sourceKey, hash]);
    const candidatePaths = [...new Set(candidates.map((candidate) => candidate.path))].sort(cmp);
    const requestKey = digest([...packages.map((entry) => entry.pkg.ImportPath).sort(cmp),
      signatureTypes ? "types" : "body", candidatePaths]);
    const saved = cacheKey ? run.cache.get("go-symbols@3", "workspace", cacheKey) as Record<string, Graph> | undefined : undefined;
    const hit = saved?.[requestKey];
    if (hit && Array.isArray(hit.nodes) && Array.isArray(hit.edges) && Array.isArray(hit.unverified)) return hit;
    let exe: string;
    try {
      exe = binary(ctx, toolchain);
    } catch (error) {
      ctx.warn(`brgo unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return emptyGraph();
    }
    const routes = importPrefixes(inventory.layout);
    const historical = ctx.historicalSources;
    const input = packages.map((entry) => brgoInput(entry.pkg, routes));
    if (historical) {
      // Deleted or renamed symbols are resolved against the prior source: overlay the old
      // file texts onto the listed packages, module by module.
      const byModule = new Map<GoModule, Map<string, string>>();
      for (const [file, text] of Object.entries(historical)) {
        const module = moduleForFile(inventory.layout, file);
        if (!module) continue;
        const texts = byModule.get(module) ?? new Map<string, string>();
        texts.set(file, text);
        byModule.set(module, texts);
      }
      for (const [module, texts] of byModule) {
        for (const overlay of requestFromTexts(ctx.root, module, texts).packages) {
          const known = input.find(pkg => pkg.importPath === overlay.importPath);
          if (!known) { input.push(overlay); continue; }
          known.goFiles = [...new Set([...known.goFiles, ...overlay.goFiles])];
          known.testGoFiles = [...new Set([...known.testGoFiles,
            ...overlay.testGoFiles.filter(file => !known.xTestGoFiles.includes(file))])];
        }
      }
      for (const pkg of input) {
        const keep = (name: string) => !ctx.historicalExcluded?.has(relPosix(ctx.root, path.join(pkg.dir, name)));
        pkg.goFiles = pkg.goFiles.filter(keep);
        pkg.testGoFiles = pkg.testGoFiles.filter(keep);
        pkg.xTestGoFiles = pkg.xTestGoFiles.filter(keep);
      }
    }
    const request: BrgoRequest = {
      root: ctx.root,
      modulePath: inventory.layout.modules[0]?.path ?? "",
      modulePaths: [...routes],
      packages: input,
      signatureTypes,
      ...(historical ? { sources: historical } : {}),
    };
    try {
      const response = !historical && hash && run.inventoryCacheable && run.fileHashes ?
        scanPackages(exe, request, packages.map((entry) => entry.pkg), run.fileHashes, run.cache,
          digest([hash, toolchain.version]), env, digest, ctx.analysisBudget?.remaining(120_000)) :
        callBrgo(exe, request, env, ctx.analysisBudget?.remaining(120_000));
      const scanned = brgoGraph(ctx.root, response, packages);
      // A dynamic site in a package that cannot reach the change is noise: report only
      // sites inside this run's candidate files.
      const graph = candidatePaths.length === 0
        ? scanned
        : { ...scanned, unverified: scanned.unverified.filter((site) => candidatePaths.includes(site.file)) };
      if (cacheKey) {
        if (inventory.key) {
          const scope = run.cache.get("go-scan-scope@1", "worktree", inventory.key);
          if (!Array.isArray(scope) || scope.length < packages.length) {
            run.cache.set("go-scan-scope@1", "worktree", inventory.key,
              packages.map((entry) => entry.pkg.ImportPath).sort(cmp));
          }
        }
        const results = { ...saved, [requestKey]: graph };
        for (const key of Object.keys(results).slice(0, -8)) delete results[key];
        run.cache.set("go-symbols@3", "workspace", cacheKey, results);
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
      if (goFiles.length === 0) return emptyGraph();
      const { toolchain } = toolchainFor(ctx);
      const layout = layoutFor(ctx, files);
      if (!toolchain) return degradedGoGraph(ctx.root, goFiles, ctx.warn, { layout, budget: ctx.analysisBudget });
      if (layout.kind === "none") {
        return degradedGoGraph(ctx.root, goFiles, ctx.warn, {
          layout,
          budget: ctx.analysisBudget,
          warning: `no go.mod found under ${ctx.root}; Go imports are matched by directory name (inferred)`,
        });
      }
      const inventory = inventoryFor(ctx, toolchain, files);
      const listedDirs = new Set(inventory.entries.map((entry) => importDir(entry.pkg, entry.module)));
      const failedRoots = new Set(inventory.failed.map((entry) => entry.module.root));
      // A file excluded by `//go:build ignore` is not part of any package; the parse-only
      // pass below drops it while reading, so it keeps only its discovery file node.
      const ignored = new Set<string>();
      const unlisted = goFiles.filter((file) => {
        const module = moduleForFile(layout, file.path);
        if (!module) return true;
        if (failedRoots.has(module.root)) return true;
        return !listedDirs.has(dirOfFile(file.path) === "" ? "." : dirOfFile(file.path));
      });
      const warnings: string[] = [];
      for (const entry of inventory.failed) {
        warnings.push(`go list failed for ${entry.module.dir || "."}: ${entry.error}; analysed by parsing instead`);
      }
      for (const entry of inventory.parsed) {
        warnings.push(`go list gave no files for ${entry.module.dir || "."} (${entry.error}); ` +
          "its packages were read from the source instead");
      }
      if (layout.kind === "modules" && layout.skipped > 0) {
        warnings.push(`${layout.skipped} further go.mod files under ${ctx.root} were not analysed (limit ${layout.modules.length + layout.skipped})`);
      }
      const unlistedNoModule = unlisted.filter((file) => !moduleForFile(layout, file.path));
      const listed = inventory.entries.length > 0
        ? moduleGraphFromList(ctx.root, goFiles, inventory.entries, layout)
        : emptyGraph();
      const parsed = unlisted.length === 0 ? emptyGraph() : degradedGoGraph(ctx.root, unlisted, () => {}, {
        layout,
        budget: ctx.analysisBudget,
        warning: "",
        dropIgnored: true,
        ignoredOut: ignored,
      });
      const unlistedNoModuleTop = unlistedNoModule.length - [...ignored].filter((file) => !moduleForFile(layout, file)).length;
      if (unlistedNoModuleTop > 0) {
        warnings.push(`no go.mod found for ${unlistedNoModuleTop} of the Go files under ${ctx.root}; ` +
          "their imports are matched by directory name (inferred)");
      }
      if (hasMissingExternal(inventory.entries, layout, ctx.root, env)) {
        warnings.push("module cache cold; external packages not analysed");
      }
      for (const message of warnings) warnOnce(ctx, message);
      const nodes = new Map<string, GraphNode>();
      for (const node of [...listed.nodes, ...parsed.nodes]) if (!nodes.has(node.id)) nodes.set(node.id, node);
      const edges = [...listed.edges, ...parsed.edges];
      const unverified = [...listed.unverified, ...parsed.unverified];
      return {
        nodes: [...nodes.values()].sort((a, b) => cmp(a.id, b.id)),
        edges: edges.sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind) ||
          cmp(a.file, b.file) || a.line - b.line),
        unverified,
      };
    },
    async resolveUses(targets, candidates, ctx) {
      const { toolchain } = toolchainFor(ctx);
      if (!toolchain) return emptyGraph();
      return symbolGraph(targets, candidates, ctx, toolchain);
    },
    async changedSymbols(diffs, ctx) {
      if (diffs.length === 0) return [];
      const { toolchain, notes } = toolchainFor(ctx);
      const layout = layoutFor(ctx);
      if (!toolchain) {
        warnOnce(ctx, `go unavailable (${notes.join("; ")}); Go changes are not identified`);
        return [];
      }
      if (layout.kind === "none") {
        warnOnce(ctx, `no go.mod found under ${ctx.root}; Go changes are reported without symbols`);
        return [];
      }

      const newTexts = new Map<string, string>();
      const oldTexts = new Map<string, string>();
      const warnings: string[] = [];
      const unowned: string[] = [];
      const byModule = new Map<GoModule, FileDiff[]>();
      for (const diff of diffs) {
        const file = diff.status === "deleted" ? (diff.oldFile ?? diff.file) : diff.file;
        const module = moduleForFile(layout, file);
        if (!module) {
          unowned.push(file);
          continue;
        }
        const list = byModule.get(module) ?? [];
        list.push(diff);
        byModule.set(module, list);
        const text = diff.status === "deleted"
          ? diff.oldText
          : (readText(ctx.root, file) ?? diff.oldText);
        if (text !== undefined) newTexts.set(file, text);
        if (diff.oldText !== undefined) oldTexts.set(file, diff.oldText);
      }
      if (unowned.length > 0) {
        warnings.push(`no go.mod found for changed Go files under ${ctx.root}; their changes are not analysed`);
      }
      if (newTexts.size === 0 || byModule.size === 0) {
        for (const message of warnings) warnOnce(ctx, message);
        return [];
      }
      const run = state(ctx);
      const helper = helperHash(ctx);
      let exe: string;
      try {
        exe = binary(ctx, toolchain);
      } catch {
        for (const message of warnings) warnOnce(ctx, message);
        return [];
      }

      const out = new Map<string, ChangedSymbol>();
      const strength: Record<ChangedSymbol["changeType"], number> = { body: 1, signature: 2, added: 3, deleted: 4 };
      for (const [module, moduleDiffs] of byModule) {
        const moduleFiles = new Set([...newTexts.keys()].filter((file) => moduleForFile(layout, file) === module));
        const localNew = new Map([...newTexts].filter(([file]) => moduleFiles.has(file)));
        const changeKey = digest([module.path, module.dir, toolchain, helper, moduleDiffs, [...localNew]]);
        const cached = run.cache.get("go-changes@2", "worktree", changeKey);
        if (Array.isArray(cached)) {
          for (const symbol of cached as ChangedSymbol[]) out.set(symbol.id, symbol);
          continue;
        }
        let current: BrgoDeclaration[];
        const previous: BrgoDeclaration[] = [];
        try {
          const reused = localNew === newTexts ? reusePackageDeclarations(ctx, toolchain, exe, localNew) : undefined;
          current = !localNew.size ? [] : reused ?? declarationsOf(callBrgo(exe, requestFromTexts(ctx.root, module, localNew), env));
          const moduleOld = new Map([...oldTexts].filter(([file]) => moduleFiles.has(file)));
          if (moduleOld.size > 0) {
            const history = digest([ctx.root, module.path, module.dir, toolchain, helper, [...moduleOld]]);
            const saved = run.cache.get("go-old-declarations@1", "revision", history);
            if (Array.isArray(saved)) previous.push(...saved as BrgoDeclaration[]);
            else {
              previous.push(...declarationsOf(callBrgo(exe, requestFromTexts(ctx.root, module, moduleOld), env)));
              run.cache.set("go-old-declarations@1", "revision", history, previous);
            }
          }
        } catch (error) {
          warnOnce(ctx, `brgo could not read the changed files of ${module.dir || "."}: ` +
            `${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        const previousBySignature = new Map(previous.map((decl) => [decl.id, decl.signature]));
        const currentById = new Set(current.map(decl => decl.id));
        for (const diff of moduleDiffs) {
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
              else if (diff.status === "deleted" || removed && !currentById.has(decl.id)) changeType = "deleted";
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
        const moduleChanged = [...out.values()].filter((symbol) => moduleFiles.has(symbol.file));
        run.cache.set("go-changes@2", "worktree", changeKey, moduleChanged);
      }
      for (const message of warnings) warnOnce(ctx, message);
      if (!ctx.cache) run.cache.save();
      return [...out.values()].sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.id, b.id));
    },
    async testSelector(): Promise<TestSelector> {
      return {
        isTestFile: (p) => p.endsWith("_test.go"),
        plan: async () => [],
      };
    },
  };
}

/** All import prefixes of a layout: module paths and their local replacement prefixes. */
function importPrefixes(layout: GoLayout): Set<string> {
  const out = new Set<string>();
  for (const module of layout.modules) {
    out.add(module.path);
    for (const replace of module.localReplaces ?? []) out.add(replace.prefix);
  }
  return out;
}

/** Every `go.mod` below a directory, bounded; used when no file list is available. */
function walkGoMods(root: string): string[] {
  const out: string[] = [];
  const stack: string[] = [""];
  let seen = 0;
  while (stack.length > 0 && seen < 20000) {
    const rel = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(path.join(root, ...rel.split("/").filter(Boolean)), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "vendor" || entry.name === "node_modules" || entry.name === "testdata") continue;
        if (entry.name.startsWith(".") && entry.name !== ".") continue;
        if (child.split("/").length > 8) continue;
        stack.push(child);
      } else if (entry.isFile() && entry.name === "go.mod") {
        out.push(child);
      }
    }
  }
  return out;
}

/** Layout summary for `br doctor` (no spawning, no analysis). */
export function describeGoLayout(root: string, env: NodeJS.ProcessEnv = process.env, files?: readonly string[]): {
  kind: GoLayout["kind"];
  modules: GoModule[];
  lines: string[];
  skipped: number;
} {
  const layout = discoverLayout(root, files ?? walkGoMods(root), env);
  const lines = layout.kind === "none" ? [] : describeModules(layout);
  return { kind: layout.kind, modules: layout.modules, lines, skipped: layout.skipped };
}

/** Shared adapter instance (the registry's M1 entry point). */
export const goAdapter: Adapter = createGoAdapter();
