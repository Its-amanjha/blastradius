/**
 * Build-once/reuse cache for the stdlib-only `brgo` helper and the C4 request
 * round-trip. Every process spawn goes through core/proc.ts; every Go command
 * gets goEnv() (and GOWORK=off for the build).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../core/proc.js";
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
  packages: BrgoInputPackage[];
  /** C4 extension: posix root-relative path -> exact source text (no disk writes). */
  sources?: Record<string, string>;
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
export function helperSourcesHash(dir: string): string {
  const files: string[] = [];
  function walk(current: string): void {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        if (name !== "testdata") walk(full);
      } else if (name.endsWith(".go") || name === "go.mod") {
        files.push(full);
      }
    }
  }
  walk(dir);
  files.sort();
  const hash = createHash("sha1");
  for (const file of files) {
    hash.update(path.relative(dir, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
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
): BrgoBuild {
  const hash = helperSourcesHash(dir);
  const version = (toolchain.version.trim().split(/\s+/)[0] ?? "go").replace(/[^A-Za-z0-9._-]/g, "_");
  const exeName = `brgo-${hash}-${version}${process.platform === "win32" ? ".exe" : ""}`;
  const exe = path.join(cacheDir, exeName);
  if (existsSync(exe)) return { exe, built: false, ms: 0, hash };
  mkdirSync(cacheDir, { recursive: true });
  const began = performance.now();
  const result = run(toolchain.exe, ["build", "-o", exe, "."], {
    cwd: dir,
    env: { ...goEnv(env), GOWORK: "off" },
    timeoutMs: 180_000,
  });
  const ms = performance.now() - began;
  if (!result.ok || !existsSync(exe)) {
    throw new Error(`brgo build failed: ${(result.error ?? result.stderr.trim()) || "no binary produced"}`);
  }
  return { exe, built: true, ms, hash };
}

/** Send one C4 request and parse the single C4 response. */
export function callBrgo(
  exe: string,
  request: BrgoRequest,
  env: NodeJS.ProcessEnv = process.env,
): BrgoResponse {
  const result = run(exe, [], {
    input: JSON.stringify(request),
    env: goEnv(env),
    timeoutMs: 120_000,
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
 * Adapt one go list package to the C4 inventory. When `modulePath` is given,
 * only in-module imports are listed: out-of-module packages stay stubs inside
 * brgo and are never sent as packages of their own.
 */
export function brgoInput(pkg: GoListPackage, modulePath?: string): BrgoInputPackage {
  const imports = (pkg.Imports ?? []).filter((imp) =>
    modulePath === undefined || imp === modulePath || imp.startsWith(`${modulePath}/`),
  );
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
