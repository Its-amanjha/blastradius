import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const IS_WINDOWS = process.platform === "win32";

/** Native path -> posix, for anything that leaves this module. */
export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** posix, strips a leading "./" and trailing slashes; "." stays ".". */
export function normalizeRel(p: string): string {
  const posix = toPosix(p).replace(/\\/g, "/");
  const trimmed = posix.replace(/^\.\//, "").replace(/\/+$/, "");
  return trimmed === "" ? "." : trimmed;
}

/** Merge key: relative posix path, case-folded on Windows. */
export function keyOf(file: string): string {
  const n = normalizeRel(file);
  return IS_WINDOWS ? n.toLowerCase() : n;
}

export function relFrom(root: string, abs: string): string {
  return normalizeRel(path.relative(root, abs));
}

/**
 * Copy-paste form of one argument. argv never goes through a shell, so quoting is for humans
 * only; it matters for paths with spaces (a required fixture shape).
 */
export function quoteArg(arg: string): string {
  if (arg === "") return '""';
  if (/[\s"'`$&|<>();*?]/.test(arg)) return `"${arg.replace(/"/g, '\\"')}"`;
  return arg;
}

/** Nearest directory at or above `startDir` (stopping at `root`) that contains `name`. */
export function findUp(startDir: string, root: string, name: string): string | null {
  const stop = path.resolve(root);
  let dir = path.resolve(startDir);
  if (dir !== stop && !dir.startsWith(stop + path.sep)) return null;
  for (;;) {
    if (existsSync(path.join(dir, name))) return dir;
    if (dir === stop) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The TypeScript adapter's selector (`src/adapters/typescript/files.ts`) decides which files are
// tests, and this predicate decides the denominator of "Tests to run: X of Y". Keep the two
// identical, including the sibling `test.ts` convention and the `e2e/` directory: otherwise a
// selected test can outnumber the total it is counted against.
const JS_TEST_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test\.[cm]?[jt]sx?$/i;
const JS_TEST_DIR_RE = /(?:^|\/)(?:__tests__|e2e)\//i;
const JS_EXTENSION_RE = /\.[cm]?[jt]sx?$/i;

export function isJsTestFile(file: string): boolean {
  if (!JS_EXTENSION_RE.test(file)) return false;
  return JS_TEST_RE.test(file) || JS_TEST_DIR_RE.test(file);
}

export function isPyTestFile(file: string): boolean {
  const base = path.posix.basename(file);
  return /^test_.+\.py$/.test(base) || /_test\.py$/.test(base);
}

export function isGoTestFile(file: string): boolean {
  return /_test\.go$/.test(file);
}

export type Family = "js" | "python" | "go" | null;

export function familyOf(file: string): Family {
  const f = file.toLowerCase();
  if (f.endsWith(".go")) return "go";
  if (f.endsWith(".py")) return "python";
  if (/\.(m|c)?[jt]sx?$/.test(f)) return "js";
  return null;
}

export function languageOf(file: string): string {
  const family = familyOf(file);
  if (family === "python") return "python";
  if (family === "go") return "go";
  return "typescript";
}

/** Conventional test locations for a changed source file (posix, relative to root). */
export function conventionPaths(changed: string): string[] {
  const family = familyOf(changed);
  const dir = path.posix.dirname(changed);
  const base = path.posix.basename(changed);
  const out: string[] = [];
  const join = (...parts: string[]) => normalizeRel(parts.join("/"));

  if (family === "js") {
    const ext = base.slice(base.lastIndexOf("."));
    const stem = base.slice(0, base.lastIndexOf("."));
    out.push(join(dir, `${stem}.test${ext}`));
    out.push(join(dir, `${stem}.spec${ext}`));
    out.push(join(dir, `__tests__/${base}`));
    out.push(join(dir, `__tests__/${stem}.test${ext}`));
  } else if (family === "python") {
    if (base === "__init__.py") return out;
    const stem = base.slice(0, -3);
    out.push(join(dir, `test_${stem}.py`));
    out.push(join(dir, "tests", `test_${stem}.py`));
    out.push(join("tests", `test_${stem}.py`));
    out.push(`test_${stem}.py`);
  }
  return out;
}

export function isTestFileForFamily(file: string, family: Family): boolean {
  if (family === "js") return isJsTestFile(file);
  if (family === "python") return isPyTestFile(file);
  if (family === "go") return isGoTestFile(file);
  return false;
}

const SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "dist", "build", "target", "__pycache__",
  ".mypy_cache", ".pytest_cache", ".tox", ".next", "coverage",
]);

function walkTestFiles(root: string, family: Exclude<Family, null>, onTest: (abs: string) => void): void {
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.isDirectory()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isTestFileForFamily(relFrom(root, abs), family)) onTest(abs);
    }
  };
  walk(root);
}

/** Count test files of one family anywhere under root. No subprocess, no source execution. */
export function countTestFiles(root: string, family: Exclude<Family, null>): number {
  let count = 0;
  walkTestFiles(root, family, () => { count += 1; });
  return count;
}

/** Go's denominator is the number of packages containing at least one `_test.go` file. */
export function countGoTestPackages(root: string): number {
  const dirs = new Set<string>();
  walkTestFiles(root, "go", (abs) => dirs.add(path.dirname(abs)));
  return dirs.size;
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  bin?: string | Record<string, string>;
}

export type PackageManagerLike = "pnpm" | "yarn" | "npm";

/** pnpm-lock.yaml -> pnpm, yarn.lock -> yarn, otherwise npx. Searched from `dir` up to root. */
export function packageManagerFor(dir: string, root: string): PackageManagerLike {
  const stop = path.resolve(root);
  let at = path.resolve(dir);
  if (at !== stop && !at.startsWith(stop + path.sep)) return "npm";
  for (;;) {
    if (existsSync(path.join(at, "pnpm-lock.yaml"))) return "pnpm";
    if (existsSync(path.join(at, "yarn.lock"))) return "yarn";
    if (at === stop) return "npm";
    const parent = path.dirname(at);
    if (parent === at) return "npm";
    at = parent;
  }
}
