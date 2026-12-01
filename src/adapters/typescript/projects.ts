import path from "node:path";
import ts from "typescript";
import type { FileRef } from "../../core/adapter.js";
import type { CompilerInputs } from "./compiler-inputs.js";
import { claims, relativeFile } from "./syntax.js";

export interface Manifest {
  name?: string;
  private?: boolean;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  main?: string;
  module?: string;
  types?: string;
  typings?: string;
  exports?: unknown;
  bin?: string | Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

export interface Project {
  readonly dir: string;
  readonly options: ts.CompilerOptions;
  readonly resolution: ts.ModuleResolutionCache;
}

const defaults: ts.CompilerOptions = {
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
  allowJs: true, noEmit: true, skipLibCheck: true,
};
const canonical = (file: string): string =>
  ts.sys.useCaseSensitiveFileNames ? path.resolve(file) : path.resolve(file).toLowerCase();

function glob(pattern: string): RegExp {
  const segments = pattern.replace(/^\.\//, "").replace(/\/$/, "").split("/");
  const expression = segments.map((segment, i) => segment === "**" ?
    (i === segments.length - 1 ? ".*" : "(?:[^/]+/)*") :
    segment.replace(/[|\\{}()[\]^$+.]/g, "\\$&").replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]") + (i === segments.length - 1 ? "" : "/")).join("");
  return new RegExp("^" + expression + "$");
}

function pnpmPatterns(text: string): string[] {
  const block = /^packages:[ \t]*(.*)(?:\r?\n((?:[ \t]+[^\r\n]*\r?\n?)*)|$)/m.exec(text);
  if (!block) return [];
  const inline = /^\[([^\]]*)\]/.exec(block[1] ?? "");
  const entries = inline ? (inline[1] ?? "").split(",") :
    (block[2] ?? "").split(/\r?\n/).flatMap(line => /^\s*-\s+(.+)$/.exec(line)?.[1] ?? []);
  return entries.map(value => {
    const match = /^\s*(?:"([^"]*)"|'([^']*)'|([^#]+))/.exec(value);
    return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  }).filter(Boolean);
}

function parts(name: string): [name: string, subpath: string] {
  const segments = name.split("/");
  const length = name.startsWith("@") ? 2 : 1;
  return [segments.slice(0, length).join("/"), segments.slice(length).join("/")];
}

function exported(exports: unknown, subpath: string, conditions: Set<string>): string[] {
  const key = subpath ? "./" + subpath : ".";
  if (exports && typeof exports === "object" && !Array.isArray(exports)) {
    const map = exports as Record<string, unknown>;
    if (Object.keys(map).some(name => name.startsWith("."))) {
      if (Object.hasOwn(map, key)) return conditional(map[key], conditions);
      const patterns = Object.keys(map).filter(name => name.includes("*"))
        .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
      for (const pattern of patterns) {
        const [prefix = "", suffix = "", extra] = pattern.split("*");
        if (extra !== undefined || !key.startsWith(prefix) || !key.endsWith(suffix) ||
          key.length < prefix.length + suffix.length) continue;
        const wildcard = key.slice(prefix.length, key.length - suffix.length);
        return conditional(map[pattern], conditions).map(target => target.replaceAll("*", wildcard));
      }
      return [];
    }
  }
  return subpath ? [] : conditional(exports, conditions);
}

function conditional(value: unknown, conditions: Set<string>): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(item => conditional(item, conditions));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([condition, target]) =>
    conditions.has(condition) ? conditional(target, conditions) : []);
}

export class Projects {
  private readonly fallback: Project;
  private readonly configByDir = new Map<string, string | undefined>();
  private readonly projects = new Map<string, Project>();
  private readonly owners = new Map<string, Project>();
  private readonly manifests = new Map<string, Manifest | undefined>();
  private readonly packages = new Map<string, { dir: string; manifest: Manifest }>();
  private readonly nearestPackages = new Map<string, { dir: string; manifest: Manifest } | undefined>();
  private readonly inventory = new Set<string>();
  private readonly workspaceResolutions = new WeakMap<Project, Map<string, ts.ResolvedModuleFull | undefined>>();
  private readonly resolutions = new Map<string, ts.ResolvedModuleWithFailedLookupLocations>();
  private readonly warnings = new Set<string>();

  constructor(private readonly root: string, private readonly host: CompilerInputs["host"],
    private readonly warn: (text: string) => void) {
    this.fallback = this.makeProject(root, defaults);
  }

  initialize(files: FileRef[]): void {
    for (const file of files) this.inventory.add(canonical(file.abs));
    const npm = this.manifest(".")?.workspaces;
    const patterns = [...(Array.isArray(npm) ? npm : npm?.packages ?? []),
      ...pnpmPatterns(this.host.readFile(path.join(this.root, "pnpm-workspace.yaml")) ?? "")]
      .filter((pattern): pattern is string => typeof pattern === "string");
    const include = patterns.filter(pattern => !pattern.startsWith("!")).map(glob);
    const exclude = patterns.filter(pattern => pattern.startsWith("!")).map(pattern => glob(pattern.slice(1)));
    const dirs = new Set<string>();
    for (const { path: file } of files) {
      for (let dir = path.posix.dirname(file); !dirs.has(dir); dir = path.posix.dirname(dir)) {
        dirs.add(dir);
        if (dir === ".") break;
      }
    }
    const workspaceDirs = new Set([...dirs, ...this.workspaceDirectories(patterns)]);
    for (const dir of [...workspaceDirs].sort()) {
      if (dir !== "." && (!include.some(regex => regex.test(dir)) || exclude.some(regex => regex.test(dir)))) continue;
      const manifest = this.manifest(dir);
      if (!manifest?.name) continue;
      if (this.packages.has(manifest.name)) {
        this.note(`Duplicate workspace package "${manifest.name}" in ${dir}`);
        continue;
      }
      this.packages.set(manifest.name, { dir, manifest });
    }
    const config = this.config(this.root);
    if (config) this.load(config);
    // A referenced project can use a nonstandard config filename. Ownership
    // follows its parsed file list, with deeper directories taking priority.
    for (const dir of [...dirs].sort((a, b) => a.length - b.length)) {
      const config = this.config(path.join(this.root, dir));
      if (config) this.load(config);
    }
  }

  private workspaceDirectories(patterns: string[]): Set<string> {
    const dirs = new Set<string>();
    for (const pattern of patterns) {
      if (pattern.startsWith("!") || path.isAbsolute(pattern)) continue;
      const segments = pattern.replace(/^\.\//, "").replace(/\/$/, "").split("/");
      if (segments.includes("..")) continue;
      const seen = new Set<string>();
      const visit = (dir: string, index: number): void => {
        const segment = segments[index];
        if (segment === undefined) {
          dirs.add(dir);
          return;
        }
        if (!/[*?]/.test(segment)) {
          visit(path.posix.join(dir, segment), index + 1);
          return;
        }
        const absolute = path.join(this.root, dir);
        const real = this.host.realpath?.(absolute) ?? absolute;
        if (!relativeFile(this.root, path.join(real, "_"))) return;
        const key = index + ":" + canonical(real);
        if (seen.has(key)) return;
        seen.add(key);
        if (segment === "**") visit(dir, index + 1);
        const match = glob(segment);
        for (const child of this.host.getDirectories(absolute)) {
          if (child === "node_modules" || child.startsWith(".") || !match.test(child)) continue;
          visit(path.posix.join(dir, child), segment === "**" ? index : index + 1);
        }
      };
      visit(".", 0);
    }
    return dirs;
  }


  forFile(file: string): Project {
    const absolute = path.resolve(this.root, file);
    const owner = this.owners.get(canonical(absolute));
    if (owner) return owner;
    // Dependencies outside the inventory use the nearest discovered config.
    for (let dir = path.dirname(absolute); relativeFile(this.root, path.join(dir, "_")); dir = path.dirname(dir)) {
      const config = this.config(dir);
      if (config) {
        const project = this.load(config);
        this.owners.set(canonical(absolute), project);
        return project;
      }
      if (canonical(dir) === canonical(this.root)) break;
    }
    this.owners.set(canonical(absolute), this.fallback);
    return this.fallback;
  }

  packageFor(file: string): { dir: string; manifest: Manifest } | undefined {
    const dirname = path.posix.dirname(file);
    if (this.nearestPackages.has(dirname)) return this.nearestPackages.get(dirname);
    const visited: string[] = [];
    let found: { dir: string; manifest: Manifest } | undefined;
    for (let dir = dirname;; dir = path.posix.dirname(dir)) {
      if (this.nearestPackages.has(dir)) {
        found = this.nearestPackages.get(dir);
        break;
      }
      visited.push(dir);
      const manifest = this.manifest(dir);
      if (manifest) {
        found = { dir, manifest };
        break;
      }
      if (dir === ".") break;
    }
    for (const dir of visited) this.nearestPackages.set(dir, found);
    return found;
  }

  resolve(name: string, file: string, mode?: ts.ResolutionMode): ts.ResolvedModuleWithFailedLookupLocations {
    const key = JSON.stringify([canonical(file), name, mode]);
    const cached = this.resolutions.get(key);
    if (cached) return cached;
    if (/^internal\/[\w/-]+$/.test(name) &&
        this.inventory.has(canonical(path.join(this.root, "lib/internal/bootstrap/node.js")))) {
      const resolvedFileName = path.join(this.root, "lib", name + ".js");
      if (this.inventory.has(canonical(resolvedFileName))) {
        const result = { resolvedModule: { resolvedFileName, extension: ts.Extension.Js, isExternalLibraryImport: false } };
        this.resolutions.set(key, result);
        return result;
      }
    }
    const project = this.forFile(file);
    let result = ts.resolveModuleName(name, file, project.options, this.host, project.resolution, undefined, mode);
    const declaration = result.resolvedModule?.resolvedFileName;
    const implementation = declaration && this.implementation(declaration);
    if (implementation && result.resolvedModule) {
      result = { ...result, resolvedModule: { ...result.resolvedModule, resolvedFileName: implementation } };
    }
    const nativeFile = result.resolvedModule?.resolvedFileName;
    const workspace = this.packages.has(parts(name)[0]);
    if (workspace && (!nativeFile || !claims(nativeFile) || !this.inventory.has(canonical(nativeFile)))) {
      const fallbackKey = JSON.stringify([name, mode]);
      const workspace = this.workspaceResolutions.get(project) ?? new Map<string, ts.ResolvedModuleFull | undefined>();
      this.workspaceResolutions.set(project, workspace);
      if (!workspace.has(fallbackKey)) workspace.set(fallbackKey, this.workspaceSource(name, project, mode));
      const fallback = workspace.get(fallbackKey);
      if (fallback) result = { ...result, resolvedModule: fallback };
    }
    this.resolutions.set(key, result);
    return result;
  }

  /**
   * A `.d.ts` file describes the implementation that sits next to it; the impact of an edit belongs
   * to the implementation. TypeScript's own resolution prefers the declaration, which would leave
   * every reference pointing at a file this adapter does not analyse (`claims` rejects `.d.ts`), so
   * a repository shaped `Button.js` + `Button.d.ts` had no links at all: no `imports` edge, no
   * resolved call, and nothing under "Can't prove". Map a resolved declaration onto its sibling
   * implementation, in the order TypeScript itself would pick it.
   */
  private implementation(declaration: string): string | undefined {
    const match = /^(.*)\.d\.(ts|mts|cts)$/.exec(declaration);
    if (!match) return undefined;
    for (const extension of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
      const candidate = match[1]! + extension;
      if (this.inventory.has(canonical(candidate)) && claims(candidate)) return candidate;
    }
    return undefined;
  }

  private manifest(dir: string): Manifest | undefined {
    if (!this.manifests.has(dir)) {
      const raw = this.host.readFile(path.join(this.root, dir, "package.json"));
      let manifest: Manifest | undefined;
      try { if (raw) manifest = JSON.parse(raw) as Manifest; } catch { /* resolution handles malformed metadata */ }
      this.manifests.set(dir, manifest);
    }
    return this.manifests.get(dir);
  }

  private config(dir: string): string | undefined {
    const key = canonical(dir);
    if (!this.configByDir.has(key)) {
      this.configByDir.set(key, ["tsconfig.json", "jsconfig.json"].map(name => path.join(dir, name))
        .find(this.host.fileExists));
    }
    return this.configByDir.get(key);
  }

  private makeProject(dir: string, options: ts.CompilerOptions): Project {
    return { dir, options, resolution: ts.createModuleResolutionCache(dir, canonical, options) };
  }

  private load(config: string): Project {
    const key = canonical(config);
    const existing = this.projects.get(key);
    if (existing) return existing;
    const dir = path.dirname(config);
    const read = ts.readConfigFile(config, file => this.configText(file));
    if (read.error) {
      this.note(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
      this.projects.set(key, this.fallback);
      return this.fallback;
    }
    const parsed = ts.parseJsonConfigFileContent(read.config, {
      ...this.host,
      readFile: file => file.endsWith(".json") && path.basename(file) !== "package.json" ?
        this.configText(file) : this.host.readFile(file),
    }, dir, { allowJs: true }, config);
    for (const error of parsed.errors) {
      if (error.code === 18003) continue; // inventory is intentionally limited to repository files
      this.note(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
    }
    const options = { ...defaults, ...parsed.options, allowJs: true, noEmit: true, skipLibCheck: true, traceResolution: false };
    if (options.moduleResolution === ts.ModuleResolutionKind.NodeNext) options.module = ts.ModuleKind.NodeNext;
    if (options.moduleResolution === ts.ModuleResolutionKind.Node16) options.module = ts.ModuleKind.Node16;
    const project = this.makeProject(dir, options);
    this.projects.set(key, project);
    for (const file of parsed.fileNames) {
      const id = canonical(file);
      if (!this.inventory.has(id)) continue;
      const prior = this.owners.get(id);
      if (!prior || canonical(prior.dir).length <= canonical(dir).length) this.owners.set(id, project);
    }
    for (const ref of parsed.projectReferences ?? []) {
      const file = ts.resolveProjectReferencePath(ref);
      if (this.host.fileExists(file)) this.load(file);
      else this.note(`Missing referenced project ${path.relative(this.root, file)}`);
    }
    return project;
  }

  private configText(file: string): string | undefined {
    const text = this.host.readFile(file);
    if (!text) return text;
    const config = ts.parseConfigFileTextToJson(file, text).config;
    if (!config?.extends) return text;
    const substitute = (value: unknown): unknown => {
      if (typeof value !== "string") return value;
      const [name, subpath] = parts(value);
      const pkg = this.packages.get(name);
      if (!pkg) return value;
      const conditions = new Set(["types", "node", "import", "default"]);
      const targets = [...exported(pkg.manifest.exports, subpath, conditions), subpath || "tsconfig.json"];
      for (const target of targets) {
        const absolute = path.resolve(this.root, pkg.dir, target);
        const found = [absolute, absolute + ".json", path.join(absolute, "tsconfig.json")].find(this.host.fileExists);
        if (found) return found;
      }
      return value;
    };
    config.extends = Array.isArray(config.extends) ? config.extends.map(substitute) : substitute(config.extends);
    return JSON.stringify(config);
  }

  private workspaceSource(name: string, project: Project, mode?: ts.ResolutionMode): ts.ResolvedModuleFull | undefined {
    const [packageName, subpath] = parts(name);
    const pkg = this.packages.get(packageName);
    if (!pkg) return undefined;
    const conditions = new Set(["types", "node", "default", mode === ts.ModuleKind.CommonJS ? "require" : "import",
      ...(project.options.customConditions ?? [])]);
    const exports = exported(pkg.manifest.exports, subpath, conditions);
    const entries = pkg.manifest.exports !== undefined ? exports : subpath ? [subpath] :
      [pkg.manifest.types, pkg.manifest.typings, pkg.manifest.module, pkg.manifest.main, "src/index.ts", "index.ts"];
    for (const entry of entries) {
      if (typeof entry !== "string") continue;
      const hit = this.packageTarget(pkg.dir, entry, project, mode);
      if (hit) return hit;
    }
  }

  packageTarget(dir: string, entry: string, project: Project, mode?: ts.ResolutionMode):
    ts.ResolvedModuleFull | undefined {
    const manifest = path.join(this.root, dir, "package.json");
    const rel = entry.replace(/^\.\//, "");
    if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) return;
    const suffix = rel.replace(/^(?:(?:dist|lib|build|types|out|esm|cjs)\/)+/, "")
      .replace(/\.d\.(ts|mts|cts)$/, (_, extension: string) => extension === "ts" ? ".js" :
        extension === "mts" ? ".mjs" : ".cjs");
    const source = rel.startsWith("src/") ? suffix : "src/" + suffix;
    let fallback: ts.ResolvedModuleFull | undefined;
    for (const candidate of new Set([rel, source, source.replace(/\.[cm]js$/, ".ts")])) {
      const hit = ts.resolveModuleName("./" + candidate, manifest, project.options, this.host,
        project.resolution, undefined, mode).resolvedModule;
      if (!hit || !relativeFile(this.root, hit.resolvedFileName)) continue;
      const resolved = { ...hit, isExternalLibraryImport: false };
      if (this.inventory.has(canonical(hit.resolvedFileName))) return resolved;
      fallback ??= resolved;
    }
    return fallback;
  }

  private note(message: string): void {
    if (this.warnings.has(message)) return;
    this.warnings.add(message);
    this.warn(message);
  }
}
