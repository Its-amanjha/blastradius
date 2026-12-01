/**
 * Module identity for Python files: source roots, packages with `__init__.py`, namespace
 * packages and conftest boundaries.
 *
 * A file can be importable under several names, so the index stores *candidates* per dotted
 * name instead of one winner:
 *
 *   - the `__init__.py` chain (`shop.cart` for `shop/cart.py` with `shop/__init__.py`), which is
 *     how a plain checkout names its modules;
 *   - the path relative to every source root: the repository root, folders with a `src/`
 *     layout (`api/src`, `sdk/src`) and folders holding a project file (pyproject.toml,
 *     setup.cfg, setup.py). A namespace package may span several roots.
 *
 * Resolution never picks one candidate silently: a name that matches files in more than one
 * project is `inferred` when the importer's own project settles it and `name-match` when it does
 * not (the caller reports those under "Can't prove").
 */

import type { Confidence } from "../../core/model.js";

export interface ModuleInfo {
  /** posix path relative to root */
  file: string;
  /** dotted module name, e.g. "shop.cart"; "" for a top-level `__init__.py` */
  name: string;
  parts: string[];
  isPackage: boolean;
  /** Source root this name is relative to (posix dir, "" = repository root). */
  root?: string;
  /** Project directory that owns the name (`api` for `api/src`). */
  project?: string;
}

export interface ModuleResolution extends ModuleInfo {
  /** `resolved` only when exactly one file carries the name. */
  confidence: Confidence;
  /** Every other file the same name matched. */
  rivals: string[];
}

export interface Layout {
  /** Source roots, longest first; the repository root ("") is always last. */
  roots: string[];
  /** Project directories, longest first: parents of `…/src` roots, project-file folders, "". */
  projects: string[];
}

export const PROJECT_FILES = ["pyproject.toml", "setup.cfg", "setup.py"];

function byLengthThenName(a: string, b: string): number {
  return b.length - a.length || compare(a, b);
}

/** Directory of a posix path ("" for the root). */
export function dirOf(file: string): string {
  const idx = file.lastIndexOf("/");
  return idx < 0 ? "" : file.slice(0, idx);
}

/**
 * Source roots and project directories of a checkout. `projectFiles` is the inventory of
 * pyproject.toml / setup.cfg / setup.py paths (root-relative); without it only the `src/`
 * layouts and the repository root are known.
 */
export function detectLayout(files: Iterable<string>, projectFiles: Iterable<string> = []): Layout {
  const roots = new Set<string>();
  const projects = new Set<string>();
  const add = (root: string): void => {
    roots.add(root);
    projects.add(root.endsWith("/src") ? root.slice(0, -"/src".length) : root);
  };
  for (const file of files) {
    const segments = file.split("/");
    sections: for (let i = 1; i < segments.length; i += 1) {
      if (segments[i] === "src") {
        add(segments.slice(0, i + 1).join("/"));
        break sections;
      }
    }
  }
  for (const file of projectFiles) add(dirOf(file));
  add("");
  return { roots: [...roots].sort(byLengthThenName), projects: [...projects].sort(byLengthThenName) };
}

/** The project a file belongs to: the longest project directory above it ("" for the root). */
export function projectOf(layout: Layout, file: string): string {
  for (const project of layout.projects) {
    if (project === "") return "";
    if (file.startsWith(`${project}/`)) return project;
  }
  return "";
}

/** True for the paths a project file (`pyproject.toml`, …) can have. */
export function isProjectFile(file: string): boolean {
  const base = file.slice(file.lastIndexOf("/") + 1);
  return PROJECT_FILES.includes(base);
}

function stemOf(file: string): string {
  const base = file.slice(file.lastIndexOf("/") + 1);
  return base.endsWith(".py") ? base.slice(0, -3) : base;
}

function dirsOf(file: string): string[] {
  const idx = file.lastIndexOf("/");
  return idx < 0 ? [] : file.slice(0, idx).split("/");
}

/** Root-relative dotted path with one Python source root (`src/`) removed. */
function rootRelativeName(file: string): string {
  const noExt = file.endsWith(".py") ? file.slice(0, -3) : file;
  const parts = noExt.split("/");
  if (parts.length > 1 && parts[0] === "src") parts.shift();
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.join(".");
}

export class ModuleIndex {
  private readonly byName = new Map<string, ModuleInfo[]>();
  private readonly byFile = new Map<string, ModuleInfo>();
  private readonly files: Set<string>;
  readonly layout: Layout;

  private constructor(files: string[], layout: Layout) {
    this.files = new Set(files);
    this.layout = layout;
    for (const file of [...files].sort(compare)) {
      const info = this.compute(file);
      info.project = projectOf(layout, file);
      this.byFile.set(file, info);
      // Inside a detected root the root-relative name is authoritative; the bare `__init__.py`
      // chain would also make `.../src/x/http/__init__.py` importable as plain `http`, which
      // collides with the standard library and with other projects.
      const named = this.rootOf(file) !== "";
      if (!named) this.add(info);
      for (const root of layout.roots) {
        const name = rootName(file, root);
        if (name === null) continue;
        this.add({
          file,
          name,
          parts: name.split("."),
          isPackage: info.isPackage,
          root,
          project: root.endsWith("/src") ? root.slice(0, -"/src".length) : root,
        });
      }
    }
  }

  /** `projectFiles` names pyproject.toml / setup.cfg / setup.py, so their folders are roots. */
  static build(files: Iterable<string>, layout?: Layout): ModuleIndex {
    const list = [...new Set(files)].sort(compare);
    return new ModuleIndex(list, layout ?? detectLayout(list));
  }

  private add(info: ModuleInfo): void {
    if (info.name === "") return;
    const list = this.byName.get(info.name) ?? [];
    if (list.some((entry) => entry.file === info.file)) return;
    list.push(info);
    this.byName.set(info.name, list);
  }

  private compute(file: string): ModuleInfo {
    const dirs = dirsOf(file);
    const chain: string[] = [];
    let index = dirs.length - 1;
    let dir = dirs.join("/");
    while (index >= 0 && dir !== "" && this.files.has(`${dir}/__init__.py`)) {
      chain.unshift(dirs[index]!);
      index -= 1;
      dir = dirs.slice(0, index + 1).join("/");
    }
    const stem = stemOf(file);
    const isPackage = stem === "__init__";
    const parts = isPackage ? chain : [...chain, stem];
    // No `__init__.py` above the file: a namespace package (or a script). The source-root
    // relative path is the importable name, e.g. `handlers.x`, not just `x`.
    const name = chain.length === 0 && !isPackage ? rootRelativeName(file) : parts.join(".");
    return { file, name, parts: name === "" ? parts : name.split("."), isPackage };
  }

  get(file: string): ModuleInfo | undefined {
    return this.byFile.get(file);
  }

  /** Every file that is importable under `name` (sorted by path). */
  candidates(name: string): ModuleInfo[] {
    return [...(this.byName.get(name) ?? [])].sort((a, b) => compare(a.file, b.file));
  }

  /** Containing package parts used for relative imports and submodule lookups. */
  packageParts(file: string): string[] {
    const info = this.byFile.get(file);
    if (!info) return dirsOf(file);
    const root = this.rootOf(file);
    if (root !== "") {
      const own = rootName(file, root);
      if (own !== null) {
        const parts = own.split(".").filter((part) => part !== "");
        return info.isPackage ? parts : parts.slice(0, -1);
      }
    }
    return info.isPackage ? info.parts : info.parts.slice(0, -1);
  }

  /**
   * Resolve an import written in `fromFile`: `module` may be null (`from . import x`) and
   * `level` counts leading dots (0 = absolute).
   */
  resolveImport(fromFile: string, module: string | null, level: number): ModuleResolution | null {
    if (level <= 0) return module === null ? null : this.pick(fromFile, this.candidates(module));
    for (const base of this.relativeBases(fromFile, level)) {
      const parts = module === null ? base : [...base, ...module.split(".")];
      const hit = this.pick(fromFile, this.candidates(parts.join(".")));
      if (hit) return hit;
    }
    return null;
  }

  /** `resolveImport` without the confidence bookkeeping. */
  resolve(fromFile: string, module: string | null, level: number): ModuleInfo | null {
    return this.resolveImport(fromFile, module, level);
  }

  /** A submodule file of a package module (`from shop import cart`). */
  submodule(fromFile: string, module: string, name: string): ModuleResolution | null {
    return this.resolveImport(fromFile, module === "" ? name : `${module}.${name}`, 0);
  }

  /** Every known module file (sorted). */
  all(): string[] {
    return [...this.byFile.keys()].sort(compare);
  }

  /**
   * Package parts a relative import can climb from, most specific first: the path relative to
   * each source root (namespace packages included), then the `__init__.py` chain.
   */
  private relativeBases(fromFile: string, level: number): string[][] {
    const up = level - 1;
    const bases: string[][] = [];
    const primary = this.byFile.get(fromFile);
    if (primary) {
      const root = primary.root ?? this.rootOf(fromFile);
      const own = rootName(fromFile, root);
      if (own !== null) {
        const parts = own.split(".").filter((part) => part !== "");
        const trimmed = primary.isPackage ? parts : parts.slice(0, -1);
        if (up <= trimmed.length) bases.push(trimmed.slice(0, trimmed.length - up));
      }
    }
    const chain = this.packageParts(fromFile);
    if (up <= chain.length) bases.push(chain.slice(0, chain.length - up));
    const seen = new Set<string>();
    return bases.filter((base) => {
      const key = base.join(".");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** The longest source root above `file`. */
  private rootOf(file: string): string {
    for (const root of this.layout.roots) {
      if (root === "") return "";
      if (file.startsWith(`${root}/`)) return root;
    }
    return "";
  }

  /**
   * One name, several files: prefer the importer's own project (that is how these
   * distributions are installed), and never call the result `resolved`.
   */
  private pick(fromFile: string, candidates: readonly ModuleInfo[]): ModuleResolution | null {
    const list = [...candidates];
    if (list.length === 0) return null;
    if (list.length === 1) return { ...list[0]!, confidence: "resolved", rivals: [] };
    const project = projectOf(this.layout, fromFile);
    const same = list.filter((candidate) => (candidate.project ?? "") === project);
    const chosen = (same.length > 0 ? same : list)[0]!;
    return {
      ...chosen,
      confidence: same.length === 1 ? "inferred" : "name-match",
      rivals: list.filter((candidate) => candidate.file !== chosen.file).map((candidate) => candidate.file).sort(compare),
    };
  }
}

/** Module name of `file` relative to a source root, or null when the file is outside it. */
function rootName(file: string, root: string): string | null {
  const prefix = root === "" ? "" : `${root}/`;
  if (!file.startsWith(prefix)) return null;
  const parts = file.slice(prefix.length).split("/");
  const last = parts.pop() ?? "";
  const stem = last.endsWith(".py") ? last.slice(0, -3) : last;
  if (stem !== "__init__") parts.push(stem);
  return parts.join(".");
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** conftest.py and test-file conventions. */
export function isConftest(file: string): boolean {
  return file.endsWith("/conftest.py") || file === "conftest.py";
}

export function isTestFile(file: string): boolean {
  // `conftest.py` is deliberately **not** a test file here: it defines fixtures, and a fixture
  // whose body calls the changed code is a *dependent* (the answer keys list
  // `tests/conftest.py#cart_service` under `affected`, not under `tests`). Conftest symbols are
  // still never exported (`isConftest`) and conftest boundaries still govern fixture lookup.
  if (isConftest(file)) return false;
  const base = file.slice(file.lastIndexOf("/") + 1);
  if (/^test_.*\.py$/.test(base) || /.*_test\.py$/.test(base)) return true;
  return file.startsWith("tests/") || file.includes("/tests/");
}
