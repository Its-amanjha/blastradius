import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { run, which } from "../core/proc.js";
import { vitestProjectFor } from "./projects.js";
import { resolvePython, type PythonToolchain } from "../adapters/python/toolchain.js";
import {
  familyOf,
  findUp,
  isJsTestFile,
  languageOf,
  normalizeRel,
  packageManagerFor,
  readJson,
  relFrom,
  type PackageJson,
} from "./paths.js";
import type { Placement, RunnerId } from "./types.js";

const JS_RUNNER_PACKAGES: Record<string, string> = {
  vitest: "vitest",
  jest: "jest",
  playwright: "@playwright/test",
  cypress: "cypress",
};

const JS_JOB_ORDER: RunnerId[] = ["vitest", "jest", "playwright", "cypress"];

export interface JsContext {
  cwd: string;
  runner: RunnerId;
  pm: "pnpm" | "yarn" | "npm";
}

/** Declared without executing anything: dependency names in pyproject.toml / requirements*.txt. */
function pythonDeclaresPytest(root: string): boolean {
  const files: string[] = [];
  for (const name of ["pyproject.toml", "setup.cfg", "tox.ini"]) {
    const p = path.join(root, name);
    if (existsSync(p)) files.push(p);
  }
  const reqDir = path.join(root, "requirements");
  try {
    if (existsSync(reqDir)) {
      for (const f of readdirSync(reqDir)) if (/\.txt$/i.test(f)) files.push(path.join(reqDir, f));
    }
  } catch {
    // unreadable directory: just skip
  }
  try {
    for (const f of readdirSync(root)) {
      if (/^requirements.*\.txt$/i.test(f)) files.push(path.join(root, f));
    }
  } catch {
    // unreadable root: just skip
  }
  for (const file of files) {
    try {
      if (/\bpytest\b/.test(readFileSync(file, "utf8"))) return true;
    } catch {
      // unreadable file: ignore
    }
  }
  return false;
}

/**
 * Runner placement. Detection never executes project code; the only thing it may run is the
 * interpreter probe `python -I -c "import pytest"`, and only with the runner gate open.
 */
export class Detector {
  private readonly pkgCache = new Map<string, PackageJson | null>();
  private pythonPromise: Promise<{ toolchain: PythonToolchain | null; notes: string[] }> | null = null;
  private pythonRunner: RunnerId | null = null;

  constructor(
    private readonly root: string,
    private readonly gateOpen: boolean,
    private readonly warn: (message: string) => void,
  ) {}

  private pkg(dir: string): PackageJson | null {
    const file = path.join(dir, "package.json");
    if (!this.pkgCache.has(file)) this.pkgCache.set(file, readJson<PackageJson>(file));
    return this.pkgCache.get(file) ?? null;
  }

  /** The JS package that owns a file, and the runner its dependencies name. */
  jsContext(absFile: string): JsContext | null {
    const pkgDir = findUp(path.dirname(absFile), this.root, "package.json");
    if (!pkgDir) return null;
    const pkg = this.pkg(pkgDir);
    if (!pkg) return null;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const rel = relFrom(this.root, absFile);
    const pm = packageManagerFor(pkgDir, this.root);

    if (deps.cypress && (rel.startsWith("cypress/") || /\.cy\.(ts|js)$/.test(rel))) {
      return { cwd: pkgDir, runner: "cypress", pm };
    }
    for (const runner of JS_JOB_ORDER) {
      const pkgName = JS_RUNNER_PACKAGES[runner];
      if (pkgName && deps[pkgName]) return { cwd: pkgDir, runner, pm };
    }
    if (isJsTestFile(rel)) return { cwd: pkgDir, runner: "node-test", pm };
    return null;
  }

  pythonToolchain(): Promise<{ toolchain: PythonToolchain | null; notes: string[] }> {
    this.pythonPromise ??= Promise.resolve(resolvePython());
    return this.pythonPromise;
  }

  /** pytest when declared or importable; otherwise unittest. */
  async pythonRunnerId(): Promise<RunnerId> {
    if (this.pythonRunner) return this.pythonRunner;
    if (pythonDeclaresPytest(this.root)) {
      this.pythonRunner = "pytest";
      return this.pythonRunner;
    }
    if (this.gateOpen) {
      const { toolchain } = await this.pythonToolchain();
      if (toolchain) {
        const probe = run(toolchain.exe, [...toolchain.prefix, "-I", "-c", "import pytest"], {
          cwd: this.root,
          timeoutMs: 20_000,
        });
        if (probe.ok) {
          this.pythonRunner = "pytest";
          return this.pythonRunner;
        }
      }
    }
    this.pythonRunner = "unittest";
    return this.pythonRunner;
  }

  async place(absFile: string, languageHint?: string): Promise<Placement | null> {
    const family = familyOf(absFile) ?? (languageHint === "go" ? "go" : languageHint === "python" ? "python" : null);
    const language = languageHint ?? languageOf(absFile);
    const startDir = (() => {
      try {
        return statSync(absFile).isDirectory() ? absFile : path.dirname(absFile);
      } catch {
        return path.dirname(absFile);
      }
    })();

    if (family === "js") {
      const ctx = this.jsContext(absFile);
      if (!ctx) {
        this.warn(`${relFrom(this.root, absFile)}: no package.json above it, so no JS test runner`);
        return null;
      }
      const rel = normalizeRel(path.relative(ctx.cwd, absFile).split(path.sep).join("/"));
      const file = relFrom(this.root, absFile);
      const notes: string[] = [];
      // Display only what can actually run here: a lockfile's package manager must be on PATH.
      let pm = ctx.pm;
      if ((pm === "pnpm" || pm === "yarn") && which(pm) === null) {
        notes.push(`${pm} not found; using npx`);
        pm = "npm";
      }
      let extra: string[] = [];
      if (ctx.runner === "vitest") {
        const choice = vitestProjectFor(ctx.cwd, rel);
        extra = choice.extra;
        if (choice.note) notes.push(choice.note);
      }
      return { runner: ctx.runner, cwd: ctx.cwd, pm, arg: rel, file, language, extra, notes };
    }

    if (family === "python") {
      const runner = await this.pythonRunnerId();
      const file = relFrom(this.root, absFile);
      return { runner, cwd: this.root, pm: null, arg: file, file, language };
    }

    if (family === "go") {
      const moduleRoot = findUp(startDir, this.root, "go.mod");
      if (!moduleRoot) {
        this.warn(`${relFrom(this.root, absFile)}: no go.mod above it, so no go test runner`);
        return null;
      }
      const dirRel = normalizeRel(path.relative(moduleRoot, startDir).split(path.sep).join("/"));
      const selector = dirRel === "." ? "." : `./${dirRel}`;
      return { runner: "go-test", cwd: moduleRoot, pm: null, arg: selector, file: selector, language: "go" };
    }

    this.warn(`${relFrom(this.root, absFile)}: no test runner for this file type`);
    return null;
  }
}
