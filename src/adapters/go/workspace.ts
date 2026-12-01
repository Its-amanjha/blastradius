/**
 * Go module layout discovery (C4). A project is analysed as one of:
 *   - a single module (`go.mod` at the root),
 *   - a workspace (`go.work`, its `use` list is the module set),
 *   - several independent modules (`go.mod` files below the root),
 *   - no module at all (parse-only, imports matched by directory name).
 *
 * The functions here only read files: no `go` process is spawned and nothing is written.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { compareStrings, toPosix } from "../../core/paths.js";
import { readModule, type GoModule } from "./list.js";

/** Directories whose `go.mod` files are never analysed (they belong to other projects). */
const SKIP_SEGMENTS = new Set(["vendor", "node_modules", "testdata"]);

/** Upper bound on modules analysed individually. Keeps a monorepo of examples bounded. */
export const MAX_SCANNED_MODULES = 24;

export interface GoLayout {
  kind: "module" | "workspace" | "modules" | "none";
  modules: GoModule[];
  /** Absolute path of the go.work that produced a workspace layout. */
  workFile: string | null;
  /** Absolute directory of that go.work (the `go list` working directory). */
  workRoot: string | null;
  /** Modules named by `use` but not analysed (outside the root, or no go.mod there). */
  unusedWorkDirs: string[];
  /** Modules found below the root but left out by MAX_SCANNED_MODULES. */
  skipped: number;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Project-relative posix directory for an absolute one ("" at the project root). */
function relativeDir(projectRoot: string, absolute: string): string {
  const rel = toPosix(path.relative(projectRoot, absolute));
  return rel === "" || rel === "." ? "" : rel.replace(/\/+$/, "");
}

function inside(projectRoot: string, absolute: string): boolean {
  const rel = path.relative(projectRoot, absolute);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** A `go.mod` at `dir` as a module, or null. */
export function moduleAt(dir: string, projectRoot: string): GoModule | null {
  const module = readModule(dir);
  if (!module) return null;
  const replaces = localReplaces(dir);
  return { ...module, dir: relativeDir(projectRoot, dir), ...(replaces.length > 0 ? { localReplaces: replaces } : {}) };
}

/** The go.work file governing this project: the GOWORK setting, else one at the root. */
export function workFileFor(projectRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const setting = env.GOWORK?.trim();
  if (setting && setting !== "auto" && setting !== "off") {
    const resolved = path.resolve(projectRoot, setting);
    return isFile(resolved) ? resolved : null;
  }
  if (setting === "off") return null;
  const candidate = path.join(projectRoot, "go.work");
  return isFile(candidate) ? candidate : null;
}

/** Parse the `use` list of a go.work file (both the block form and single-line `use ./x`). */
export function parseWorkUses(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (inBlock) {
      if (line.startsWith(")")) { inBlock = false; continue; }
      if (line) out.push(line.replace(/^"|"$/g, ""));
      continue;
    }
    const block = /^use\s*\(\s*$/.exec(line);
    if (block) { inBlock = true; continue; }
    const single = /^use\s+(.+)$/.exec(line);
    if (single) out.push((single[1] ?? "").trim().replace(/^"|"$/g, ""));
  }
  return out;
}

/** `replace old => ./local` targets, as absolute directories. Absolute module replacements are ignored. */
export function localReplaces(dir: string): Array<{ prefix: string; root: string }> {
  let text: string;
  try {
    text = readFileSync(path.join(dir, "go.mod"), "utf8");
  } catch {
    return [];
  }
  const out: Array<{ prefix: string; root: string }> = [];
  const line = /^\s*replace\s+(\S+)(?:\s+v\S+)?\s*=>\s*(\S+)/gm;
  for (const match of text.matchAll(line)) {
    const prefix = (match[1] ?? "").replace(/^"|"$/g, "");
    const target = (match[2] ?? "").replace(/^"|"$/g, "");
    const absolute = path.resolve(dir, target);
    if (prefix && isDir(absolute)) out.push({ prefix, root: absolute });
  }
  return out;
}

/** Every `go.mod` below the root that git discovery lists, filtered and ordered by depth. */
function scannedModules(projectRoot: string, files: readonly string[]): { dirs: string[]; skipped: number } {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const ordered = [...files].sort(compareStrings);
  for (const file of ordered) {
    const parts = file.split("/");
    if (parts[parts.length - 1] !== "go.mod" || parts.length === 1) continue;
    const dirParts = parts.slice(0, -1);
    if (dirParts.some((part) => SKIP_SEGMENTS.has(part) || part.startsWith("."))) continue;
    const dir = dirParts.join("/");
    if (seen.has(dir)) continue;
    seen.add(dir);
    dirs.push(dir);
  }
  dirs.sort((a, b) => a.split("/").length - b.split("/").length || compareStrings(a, b));
  return { dirs: dirs.slice(0, MAX_SCANNED_MODULES), skipped: Math.max(dirs.length - MAX_SCANNED_MODULES, 0) };
}

/** Decide how to analyse this project's Go code. Reads go.mod/go.work only. */
export function discoverLayout(projectRoot: string, files: readonly string[], env: NodeJS.ProcessEnv = process.env): GoLayout {
  const workFile = workFileFor(projectRoot, env);
  if (workFile) {
    const workRoot = path.dirname(workFile);
    const modules: GoModule[] = [];
    const unused: string[] = [];
    let text = "";
    try {
      text = readFileSync(workFile, "utf8");
    } catch {
      text = "";
    }
    for (const use of parseWorkUses(text)) {
      const dir = path.resolve(workRoot, use);
      const module = !inside(projectRoot, dir) ? null : moduleAt(dir, projectRoot);
      if (module) modules.push(module);
      else unused.push(use);
    }
    if (modules.length > 0) {
      return { kind: "workspace", modules: dedupe(modules), workFile, workRoot, unusedWorkDirs: unused, skipped: 0 };
    }
    const single = moduleAt(projectRoot, projectRoot);
    return single
      ? { kind: "module", modules: [single], workFile: null, workRoot: null, unusedWorkDirs: unused, skipped: 0 }
      : { kind: "none", modules: [], workFile: null, workRoot: null, unusedWorkDirs: unused, skipped: 0 };
  }
  const rootModule = moduleAt(projectRoot, projectRoot);
  if (rootModule) {
    return { kind: "module", modules: [rootModule], workFile: null, workRoot: null, unusedWorkDirs: [], skipped: 0 };
  }
  const scanned = scannedModules(projectRoot, files);
  const modules = scanned.dirs.flatMap((dir) => {
    const module = moduleAt(path.join(projectRoot, ...dir.split("/")), projectRoot);
    return module ? [module] : [];
  });
  if (modules.length === 0) {
    return { kind: "none", modules: [], workFile: null, workRoot: null, unusedWorkDirs: [], skipped: 0 };
  }
  return { kind: "modules", modules: dedupe(modules), workFile: null, workRoot: null, unusedWorkDirs: [],
    skipped: scanned.skipped };
}

function dedupe(modules: GoModule[]): GoModule[] {
  const byDir = new Map<string, GoModule>();
  for (const module of modules) if (!byDir.has(module.dir)) byDir.set(module.dir, module);
  return [...byDir.values()].sort((a, b) => compareStrings(a.dir, b.dir));
}

/** The module whose root is the closest ancestor of a project-relative file. */
export function moduleForFile(layout: GoLayout, file: string): GoModule | null {
  let best: GoModule | null = null;
  for (const module of layout.modules) {
    if (module.dir === "") { best ??= module; continue; }
    if (file.startsWith(`${module.dir}/`) && (!best || module.dir.length > best.dir.length)) best = module;
  }
  return best;
}

export interface ImportRoute {
  module: GoModule;
  /** Directory inside the module ("" for its root). */
  rel: string;
}

/**
 * Resolve an import path to a module and a module-relative directory. Longest prefix wins,
 * including local `replace` directives (C4: a local replacement counts as the same project).
 */
export function routeImport(layout: GoLayout, importPath: string): ImportRoute | null {
  let best: { length: number; route: ImportRoute } | null = null;
  const consider = (prefix: string, module: GoModule): void => {
    if (!prefix) return;
    let rel: string | null = null;
    if (importPath === prefix) rel = "";
    else if (importPath.startsWith(`${prefix}/`)) rel = importPath.slice(prefix.length + 1);
    if (rel === null) return;
    if (!best || prefix.length > best.length) best = { length: prefix.length, route: { module, rel } };
  };
  for (const module of layout.modules) {
    consider(module.path, module);
    for (const replace of module.localReplaces ?? []) {
      const target = layout.modules.find((candidate) => candidate.root === replace.root);
      if (target) consider(replace.prefix, target);
    }
  }
  return best === null ? null : (best as { route: ImportRoute }).route;
}

/** Project-relative directory of a package resolved through `routeImport`. */
export function routeDir(route: ImportRoute): string {
  const { module, rel } = route;
  if (rel === "") return module.dir === "" ? "." : module.dir;
  return module.dir === "" ? rel : `${module.dir}/${rel}`;
}

/** Directory containing a project-relative file ("" for the root). */
export function dirOfFile(file: string): string {
  const index = file.lastIndexOf("/");
  return index < 0 ? "" : file.slice(0, index);
}

/** Longest import path suffix that equals a directory; used when no go.mod exists at all. */
export function matchBySuffix(importPath: string, dirs: ReadonlySet<string>): string | null {
  const parts = importPath.split("/").filter(Boolean);
  let best: string | null = null;
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = parts.slice(i).join("/");
    if (!dirs.has(candidate)) continue;
    if (!best || candidate.length > best.length) best = candidate;
  }
  return best;
}

/** Human-readable module list for warnings and `br doctor` (max `limit` entries). */
export function describeModules(layout: GoLayout, limit = 8): string[] {
  const lines = layout.modules.slice(0, limit).map((module) =>
    `${module.dir === "" ? "." : module.dir} (${module.path})`);
  if (layout.modules.length > limit) lines.push(`… and ${layout.modules.length - limit} more`);
  return lines;
}
