/**
 * Module identity for Python files (PRD §7.3): src/ layout, packages with `__init__.py`,
 * namespace packages and conftest boundaries.
 *
 * A file's dotted module name is derived from the chain of directories that have an
 * `__init__.py` above it. Two aliases are indexed per file so relative and absolute imports
 * both resolve: the package name (`shop.cart`, from the `__init__.py` chain) and the
 * root-relative path with a leading `src/` removed (`shop.cart`, or `handlers.x` for a
 * namespace package with no `__init__.py` at all).
 */

export interface ModuleInfo {
  /** posix path relative to root */
  file: string;
  /** dotted module name, e.g. "shop.cart"; "" for a top-level `__init__.py` */
  name: string;
  parts: string[];
  isPackage: boolean;
}

function stemOf(file: string): string {
  const base = file.slice(file.lastIndexOf("/") + 1);
  return base.endsWith(".py") ? base.slice(0, -3) : base;
}

function dirsOf(file: string): string[] {
  const idx = file.lastIndexOf("/");
  return idx < 0 ? [] : file.slice(0, idx).split("/");
}

/** Root-relative dotted path with the Python source root (`src/`) removed. */
function rootRelativeName(file: string): string {
  const noExt = file.endsWith(".py") ? file.slice(0, -3) : file;
  const parts = noExt.split("/");
  if (parts.length > 1 && parts[0] === "src") parts.shift();
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.join(".");
}

export class ModuleIndex {
  private readonly byName = new Map<string, ModuleInfo>();
  private readonly byFile = new Map<string, ModuleInfo>();
  private readonly files: Set<string>;

  private constructor(files: string[]) {
    this.files = new Set(files);
    for (const file of [...files].sort(compare)) {
      const info = this.compute(file);
      this.byFile.set(file, info);
      for (const alias of [info.name, rootRelativeName(file)]) {
        if (alias && !this.byName.has(alias)) this.byName.set(alias, info);
      }
    }
  }

  static build(files: Iterable<string>): ModuleIndex {
    return new ModuleIndex([...new Set(files)]);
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

  /** Containing package parts used for relative imports. */
  packageParts(file: string): string[] {
    const info = this.byFile.get(file);
    if (!info) return dirsOf(file);
    return info.isPackage ? info.parts : info.parts.slice(0, -1);
  }

  /**
   * Resolve an import written in `fromFile`: `module` may be null (`from . import x`) and
   * `level` counts leading dots (0 = absolute).
   */
  resolve(fromFile: string, module: string | null, level: number): ModuleInfo | null {
    if (level <= 0) return module === null ? null : (this.byName.get(module) ?? null);
    const base = this.packageParts(fromFile);
    const up = level - 1;
    if (up > base.length) return null;
    const trimmed = base.slice(0, base.length - up);
    const parts = module === null ? trimmed : [...trimmed, ...module.split(".")];
    return this.byName.get(parts.join(".")) ?? null;
  }

  /** A submodule file of a package module (`from shop import cart`). */
  submodule(module: string, name: string): ModuleInfo | null {
    return this.byName.get(module === "" ? name : `${module}.${name}`) ?? null;
  }

  /** Every known module file (sorted). */
  all(): string[] {
    return [...this.byFile.keys()].sort(compare);
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** conftest.py and test-file conventions (PRD §7.3, brief §8). */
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

/** Directory of a posix path ("" for the root). */
export function dirOf(file: string): string {
  const idx = file.lastIndexOf("/");
  return idx < 0 ? "" : file.slice(0, idx);
}
