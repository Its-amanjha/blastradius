/**
 * Build-once/reuse cache for the stdlib-only `brgo` helper and the C4 request
 * round-trip. Every process spawn goes through core/proc.ts; every Go command
 * gets goEnv() (and GOWORK=off for the build).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../core/proc.js";
import { Cache } from "../../core/cache.js";
import { goEnv, type GoToolchain } from "./toolchain.js";
import type { GoListPackage } from "./list.js";

export interface BrgoInputPackage {
  importPath: string;
  dir: string;
  name: string;
  goFiles: string[];
  testGoFiles: string[];
  xTestGoFiles: string[];
  imports: string[];
}

export interface BrgoRequest {
  root: string;
  modulePath: string;
  /** C4 extension: every module path of a workspace; type errors in these are real. */
  modulePaths?: string[];
  packages: BrgoInputPackage[];
  /** C4 extension: posix root-relative path -> exact source text (no disk writes). */
  sources?: Record<string, string>;
  /** C4 extension: ask for signature/field/receiver type references. */
  signatureTypes?: boolean;
}

export interface BrgoDeclaration {
  file: string;
  line: number;
  id: string;
  name: string;
  kind: string;
  endLine: number;
  exported: boolean;
  test: boolean;
  signature: string;
}

export interface BrgoReference {
  file: string;
  line: number;
  from: string;
  to: string;
  kind: "call" | "selector";
  resolution: "types" | "syntax";
}

export interface BrgoRegistration {
  file: string;
  line: number;
  call: string;
  pattern: string;
  handler: string | null;
}

export interface BrgoGrpc {
  file: string;
  line: number;
  register: string;
  implType: string;
}

export interface BrgoDynamic {
  file: string;
  line: number;
  reason: string;
}

export interface BrgoPackageResult {
  importPath: string;
  errors: string[];
  decls: BrgoDeclaration[];
  refs: BrgoReference[];
  registrations: BrgoRegistration[];
  grpc: BrgoGrpc[];
  dynamic: BrgoDynamic[];
  mainFunc: string | null;
}

export interface BrgoResponse {
  helper: string;
  version: number;
  go: string;
  packages: BrgoPackageResult[];
}

/** Absolute path of helpers/go next to the compiled adapter. */
export function helperDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../helpers/go");
}

/** Default binary cache: %LOCALAPPDATA%\blastradius\bin on Windows, ~/.cache/blastradius/bin elsewhere. */
export function brgoCacheDir(): string {
  const base = process.platform === "win32"
    ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
    : path.join(os.homedir(), ".cache");
  return path.join(base, "blastradius", "bin");
}

/** sha1 over the sorted helper sources (excluding testdata) and go.mod. */
function helperSources(dir: string): string[] {
  const files: string[] = [];
  function walk(current: string): void {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory() || entry.isSymbolicLink() && statSync(full).isDirectory()) {
        if (entry.name !== "testdata") walk(full);
      } else if (entry.name.endsWith(".go") || entry.name === "go.mod") {
        files.push(full);
      }
    }
  }
  walk(dir);
  return files.sort();
}

export function helperSourcesHash(dir: string, files = helperSources(dir)): string {
  const hash = createHash("sha1");
  for (const file of files) {
    hash.update(path.relative(dir, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Check metadata before reading helper contents. The cache is outside the analysed repository. */
export function cachedHelperHash(dir: string, cacheDir: string): string {
  const files = helperSources(dir);
  const stamp = JSON.stringify(files.map(file => {
    const s = statSync(file);
    return [file, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs];
  }));
  const cache = Cache.load(path.join(cacheDir, "sources"));
  const hit = cache.get("brgo-source@1", dir, stamp);
  if (typeof hit === "string" && /^[a-f0-9]{40}$/.test(hit)) return hit;
  const hash = helperSourcesHash(dir, files);
  cache.set("brgo-source@1", dir, stamp, hash);
  cache.save();
  return hash;
}

export interface BrgoBuild {
  exe: string;
  /** True when this call actually ran `go build`. */
  built: boolean;
  ms: number;
  hash: string;
}

/** Return a reusable brgo binary, building it once when the hash or Go version changed. */
export function ensureBrgo(
  toolchain: GoToolchain,
  dir: string = helperDir(),
  cacheDir: string = brgoCacheDir(),
  env: NodeJS.ProcessEnv = process.env,
  hash = cachedHelperHash(dir, cacheDir),
): BrgoBuild {
  const version = (toolchain.version.trim().split(/\s+/)[0] ?? "go").replace(/[^A-Za-z0-9._-]/g, "_");
  const exeName = `brgo-${hash}-${version}${process.platform === "win32" ? ".exe" : ""}`;
  const exe = path.join(cacheDir, exeName);
  if (existsSync(exe)) return { exe, built: false, ms: 0, hash };
  mkdirSync(cacheDir, { recursive: true });
  const began = performance.now();
  const temporary = `${exe}.${process.pid}.tmp`;
  try {
    const result = run(toolchain.exe, ["build", "-o", temporary, "."], {
      cwd: dir,
      env: { ...goEnv(env), GOWORK: "off" },
      timeoutMs: 180_000,
    });
    if (!result.ok || !existsSync(temporary)) {
      throw new Error(`brgo build failed: ${(result.error ?? result.stderr.trim()) || "no binary produced"}`);
    }
    try { renameSync(temporary, exe); }
    catch (error) { if (!existsSync(exe)) throw error; }
    return { exe, built: true, ms: performance.now() - began, hash };
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Send one C4 request and parse the single C4 response. */
export function callBrgo(
  exe: string,
  request: BrgoRequest,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 120_000,
): BrgoResponse {
  const result = run(exe, [], {
    input: JSON.stringify(request),
    env: goEnv(env),
    timeoutMs,
    maxBufferBytes: 128 * 1024 * 1024,
  });
  if (!result.ok) {
    throw new Error(`brgo failed: ${(result.error ?? result.stderr.trim()) || "non-zero exit"}`);
  }
  const parsed = JSON.parse(result.stdout) as BrgoResponse;
  if (parsed.helper !== "brgo" || parsed.version !== 1 || !Array.isArray(parsed.packages)) {
    throw new Error("brgo returned an unexpected C4 envelope");
  }
  return parsed;
}

/**
 * Adapt one go list package to the C4 inventory. When module paths are given,
 * only in-project imports are listed: out-of-project packages stay stubs inside
 * brgo and are never sent as packages of their own.
 */
export function brgoInput(pkg: GoListPackage, modules?: string | ReadonlySet<string>): BrgoInputPackage {
  const inside = typeof modules === "string"
    ? (imp: string) => imp === modules || imp.startsWith(`${modules}/`)
    : modules === undefined
      ? () => true
      : (imp: string) => {
        for (const module of modules) if (imp === module || imp.startsWith(`${module}/`)) return true;
        return false;
      };
  const imports = (pkg.Imports ?? []).filter(inside);
  return {
    importPath: pkg.ImportPath,
    dir: pkg.Dir,
    name: pkg.Name,
    goFiles: pkg.GoFiles ?? [],
    testGoFiles: pkg.TestGoFiles ?? [],
    xTestGoFiles: pkg.XTestGoFiles ?? [],
    imports,
  };
}
