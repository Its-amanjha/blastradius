import type { AnalysisBudget } from "../../core/budget.js";
/**
 * Degraded Go analysis: no `go`, no helper, no process spawn.
 * Reads source text only; produces package/file nodes, inferred `imports`
 * edges and `name-match` calls. Never throws on a broken file.
 *
 * Two ways to place an import, in order:
 *   1. module-aware: the import path starts with a known module path (or a local
 *      `replace` target), so the package directory is exact;
 *   2. directory suffix: with no module metadata at all, the longest suffix of the
 *      import path that matches a project directory wins (inferred, and the caller
 *      says so in one warning).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileRef } from "../../core/adapter.js";
import type { Graph, GraphEdge, GraphNode } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import { packageId } from "./list.js";
import type { GoModule } from "./list.js";
import { matchBySuffix, routeDir, routeImport, type GoLayout } from "./workspace.js";

export interface ImportSite {
  path: string;
  alias: string | null;
  file: string;
  line: number;
}

/** Scan Go's strict `import` syntax: `import "p"`, `import alias "p"` and `import (…)`. */
export function scanImports(text: string, file: string): ImportSite[] {
  const out: ImportSite[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    const single = /^import\s+(?:(\w+|\.|_)\s+)?"([^"]+)"/.exec(line);
    if (single) {
      out.push({ path: single[2] ?? "", alias: single[1] ?? null, file, line: i + 1 });
      continue;
    }
    if (!/^import\s*\(/.test(line)) continue;
    let depth = line.split("(").length - line.split(")").length;
    for (let j = i + 1; j < lines.length && depth > 0; j += 1) {
      const body = (lines[j] ?? "").trim();
      const entry = /(?:(\w+|\.|_)\s+)?"([^"]+)"/.exec(body);
      if (entry && !body.startsWith("//")) {
        out.push({ path: entry[2] ?? "", alias: entry[1] ?? null, file, line: j + 1 });
      }
      depth += body.split("(").length - body.split(")").length;
    }
  }
  return out;
}

function node(id: string, kind: GraphNode["kind"], file: string, line: number, granularity: GraphNode["granularity"]): GraphNode {
  return { id, kind, name: id, language: "go", file, line, granularity };
}

function declaredNames(text: string): Set<string> {
  const out = new Set<string>();
  const patterns = [
    /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/gm,
    /^\s*type\s+([A-Za-z_]\w*)/gm,
    /^\s*(?:var|const)\s+([A-Za-z_]\w*)/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) out.add(match[1] ?? "");
  }
  return out;
}

export interface DegradedOptions {
  /** Modules of the project (empty for a tree with no go.mod anywhere). */
  layout?: GoLayout;
  /** Replace the default "no toolchain" warning line. */
  warning?: string;
  /** Skip files whose `//go:build` tag excludes them from the build. */
  dropIgnored?: boolean;
  /** Stop between files when the analysis budget runs out. */
  budget?: AnalysisBudget;
  /** Receives the paths `dropIgnored` left out. */
  ignoredOut?: Set<string>;
}

/** True when a file's build-tag comment excludes it from every build (`ignore`). */
export function ignoredByBuildTagText(text: string): boolean {
  const head = text.slice(0, 2048);
  return /\/\/\s*go:build\s+[^\n]*\bignore\b/.test(head) || /\/\/\s*\+build\s+[^\n]*\bignore\b/.test(head);
}

/** Build the parse-only graph for the given Go files. */
export function degradedGoGraph(
  root: string,
  files: FileRef[],
  warn: (message: string) => void,
  options: DegradedOptions = {},
): Graph {
  const layout = options.layout ?? null;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const seenNodes = new Set<string>();
  const texts = new Map<string, string>();
  function addNode(value: GraphNode): void {
    if (seenNodes.has(value.id)) return;
    seenNodes.add(value.id);
    nodes.push(value);
  }

  const namesCache = new Map<string, Set<string>>();
  const namesOf = (file: string): Set<string> => {
    let names = namesCache.get(file);
    if (!names) {
      names = declaredNames(texts.get(file) ?? "");
      namesCache.set(file, names);
    }
    return names;
  };
  const edgeKeys = new Set<string>();

  const byDir = new Map<string, FileRef[]>();
  const budget = options.budget;
  for (const [index, file] of files.entries()) {
    if (index % 64 === 0 && budget && !budget.checkpoint()) {
      budget.omit(files.slice(index).map(item => item.path));
      break;
    }
    if (!file.path.endsWith(".go")) continue;
    let text: string;
    try {
      text = readFileSync(file.abs, "utf8");
    } catch {
      text = "";
    }
    // A file whose build tag excludes it is not part of any package: it keeps only the
    // file node discovery gives it, so it contributes neither imports nor calls.
    if (options.dropIgnored && ignoredByBuildTagText(text)) {
      options.ignoredOut?.add(file.path);
      continue;
    }
    texts.set(file.path, text);
    const dir = path.posix.dirname(file.path);
    const dirFiles = byDir.get(dir) ?? [];
    dirFiles.push(file);
    byDir.set(dir, dirFiles);
    addNode(node(file.path, "file", file.path, 1, "file"));
  }

  /** Import path of each package directory, module-aware. */
  const dirToImport = new Map<string, string>();
  const moduleOf = (dir: string): GoModule | null => {
    let best: GoModule | null = null;
    for (const module of layout?.modules ?? []) {
      if (module.dir === "") { best ??= module; continue; }
      if ((dir === module.dir || dir.startsWith(`${module.dir}/`)) && (!best || module.dir.length > best.dir.length)) {
        best = module;
      }
    }
    return best;
  };
  const dirs = new Set(byDir.keys());
  for (const dir of byDir.keys()) {
    addNode(node(packageId(dir), "package", dir, 1, "package"));
    const module = moduleOf(dir);
    if (!module) continue;
    const rel = module.dir === "" ? dir : dir === module.dir ? "" : dir.slice(module.dir.length + 1);
    dirToImport.set(dir, rel === "" ? module.path : `${module.path}/${rel}`);
  }
  const importToDir = new Map<string, string>();
  for (const [dir, importPath] of dirToImport) {
    if (!importToDir.has(importPath)) importToDir.set(importPath, dir);
  }

  /** Resolve one import written inside `dir`: exact module path first, then directory suffix. */
  const targetDir = (importPath: string, dir: string): string | null => {
    if (layout) {
      const route = routeImport(layout, importPath);
      if (route) {
        const target = routeDir(route);
        if (dirs.has(target)) return target;
      }
    }
    const exact = importToDir.get(importPath);
    if (exact !== undefined) return exact;
    const suffix = matchBySuffix(importPath, dirs);
    return suffix === null || suffix === dir ? null : suffix;
  };

  for (const [dir, dirFiles] of byDir) {
    if (budget && !budget.checkpoint()) {
      budget.omit(dirFiles.map(file => file.path));
      continue;
    }
    for (const file of dirFiles) {
      const text = texts.get(file.path) ?? "";
      const imports = scanImports(text, file.path);
      for (const imp of imports) {
        const target = targetDir(imp.path, dir);
        if (target === null || target === dir) continue;
        const from = packageId(dir);
        const to = packageId(target);
        const key = `${from}\u0000${to}`;
        if (edgeKeys.has(key)) continue;
        edgeKeys.add(key);
        edges.push({
          from,
          to,
          kind: "imports",
          confidence: "inferred",
          file: file.path,
          line: imp.line,
        });
      }
      const alias = new Map<string, string>();
      for (const imp of imports) {
        const resolved = targetDir(imp.path, dir);
        if (resolved === null) continue;
        alias.set(imp.alias ?? path.posix.basename(imp.path), resolved);
      }
      for (const match of text.matchAll(/\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*\(/g)) {
        const target = alias.get(match[1] ?? "");
        if (target === undefined) continue;
        const symbol = match[2] ?? "";
        const declaration = (byDir.get(target) ?? []).find((candidate) =>
          (texts.get(candidate.path) ?? "").includes(symbol) && namesOf(candidate.path).has(symbol),
        );
        const to = declaration ? `${declaration.path}#${symbol}` : packageId(target);
        if (declaration) {
          addNode(node(to, "function", declaration.path, 1, "symbol"));
        }
        const line = text.slice(0, match.index ?? 0).split("\n").length;
        edges.push({ from: file.path, to, kind: "calls", confidence: "name-match", file: file.path, line });
      }
    }
  }

  warn(options.warning ?? "go unavailable; parse-only fallback (inferred imports, name-match calls)");
  nodes.sort((a, b) => compareStrings(a.id, b.id));
  edges.sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || compareStrings(a.kind, b.kind) ||
    compareStrings(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0));
  return { nodes, edges, unverified: [] };
}
