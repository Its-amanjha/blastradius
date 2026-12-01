/**
 * `go list` inventory: one -json object per package, no -deps,
 * always with the offline Go environment. Pure parsing helpers are exported so
 * they can be unit-tested without spawning anything.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { run } from "../../core/proc.js";
import { goEnv, type GoToolchain } from "./toolchain.js";

export interface GoListPackage {
  Dir: string;
  ImportPath: string;
  Name: string;
  GoFiles?: string[];
  TestGoFiles?: string[];
  XTestGoFiles?: string[];
  Imports?: string[];
  TestImports?: string[];
  XTestImports?: string[];
  Error?: { Err?: string; ImportStack?: string[] };
}

export interface GoModule {
  path: string;
  root: string;
}

/** Read `module <path>` from a go.mod. Returns null when there is no usable module line. */
export function readModule(root: string): GoModule | null {
  let text: string;
  try {
    text = readFileSync(path.join(root, "go.mod"), "utf8");
  } catch {
    return null;
  }
  const match = /^\s*module\s+(\S+)/m.exec(text);
  if (!match) return null;
  return { path: (match[1] ?? "").replace(/^"|"$/g, ""), root };
}

/** Split a concatenated stream of top-level JSON objects (go list -json output). */
export function parseGoListStream(text: string): GoListPackage[] {
  const out: GoListPackage[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (start < 0) {
      if (ch === "{") {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        out.push(JSON.parse(text.slice(start, i + 1)) as GoListPackage);
        start = -1;
      }
    }
  }
  return out;
}

export interface GoListResult {
  packages: GoListPackage[];
  module: GoModule | null;
  ms: number;
  ok: boolean;
  error?: string;
}

export const GO_LIST_FIELDS =
  "ImportPath,Dir,Name,Imports,TestImports,XTestImports,GoFiles,TestGoFiles,XTestGoFiles,Error";

/** Go's inventory reads package and import declarations, build directives and embeds. */
export function listSourceKey(source: string): string {
  if (/^[\t ]*\/\/go:embed(?:[\t ]|$)/m.test(source) || /[\0\uFFFD]/.test(source)) return source;
  const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[^\r\n]|[^"\\\r\n])*"|`[^`]*`|[\p{L}\p{N}_]+|[().;]/guy;
  let depth = 0;
  let seenPackage = false;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    const text = match[0];
    if (text === "(") depth++;
    else if (text === ")") depth--;
    else if (text === "package") seenPackage = true;
    else if (depth === 0 && seenPackage && /^(?:func|type|var|const)$/.test(text)) {
      return source.slice(0, match.index + text.length);
    }
  }
  return source;
}

/** Run `go list` in `root`. Never throws: a failure is returned for the degraded path. */
export function goList(root: string, toolchain: GoToolchain, env: NodeJS.ProcessEnv = process.env, timeoutMs = 60_000): GoListResult {
  const module = readModule(root);
  const began = performance.now();
  const result = run(
    toolchain.exe,
    ["list", "-e", `-json=${GO_LIST_FIELDS}`, "./..."],
    { cwd: root, env: goEnv(env), timeoutMs, maxBufferBytes: 128 * 1024 * 1024 },
  );
  const ms = performance.now() - began;
  if (!result.ok) {
    return { packages: [], module, ms, ok: false, error: (result.error ?? result.stderr.trim()) || "go list failed" };
  }
  return { packages: parseGoListStream(result.stdout), module, ms, ok: true };
}

/** posix path relative to the analysed root (Go paths on Windows may use backslashes). */
export function relPosix(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join("/");
}

/** Package id from a module-relative directory (C1). */
export function packageId(moduleRelativeDir: string): string {
  const dir = moduleRelativeDir.replace(/\\/g, "/").replace(/^\.\//, "");
  return `pkg:${dir === "" ? "." : dir}`;
}

/** Module-relative import path -> package directory posix path. */
export function importDir(pkg: GoListPackage, module: GoModule): string {
  if (pkg.ImportPath === module.path) return ".";
  const prefix = `${module.path}/`;
  return pkg.ImportPath.startsWith(prefix) ? pkg.ImportPath.slice(prefix.length) : relPosix(module.root, pkg.Dir);
}
