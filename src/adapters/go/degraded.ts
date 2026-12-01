import type { AnalysisBudget } from "../../core/budget.js";
/**
 * Degraded Go analysis: no `go`, no helper, no process spawn.
 * Reads source text only; produces package/file nodes, inferred `imports`
 * edges and `name-match` calls. Never throws on a broken file.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileRef } from "../../core/adapter.js";
import type { Graph, GraphEdge, GraphNode } from "../../core/model.js";
import { readModule, packageId } from "./list.js";

interface ImportSite {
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

/** Build the parse-only graph for the given Go files. */
export function degradedGoGraph(root: string, files: FileRef[], warn: (message: string) => void, budget?: AnalysisBudget): Graph {
  const module = readModule(root);
  const modulePath = module?.path ?? "";
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const seenNodes = new Set<string>();
  const texts = new Map<string, string>();
  function addNode(value: GraphNode): void {
    if (seenNodes.has(value.id)) return;
    seenNodes.add(value.id);
    nodes.push(value);
  }

  const byDir = new Map<string, FileRef[]>();
  for (const [index, file] of files.entries()) {
    if (index % 64 === 0 && budget && !budget.checkpoint()) {
      budget.omit(files.slice(index).map(item => item.path));
      break;
    }
    if (!file.path.endsWith(".go")) continue;
    const dir = path.posix.dirname(file.path);
    const dirFiles = byDir.get(dir) ?? [];
    dirFiles.push(file);
    byDir.set(dir, dirFiles);
    addNode(node(file.path, "file", file.path, 1, "file"));
    try {
      texts.set(file.path, readFileSync(file.abs, "utf8"));
    } catch {
      texts.set(file.path, "");
    }
  }

  /** module import path -> package id, from discovered directories. */
  const importToDir = new Map<string, string>();
  for (const dir of byDir.keys()) {
    const name = dir === "." ? modulePath : `${modulePath}/${dir}`;
    importToDir.set(name, dir);
    addNode(node(packageId(dir), "package", dir, 1, "package"));
  }

  for (const [dir, dirFiles] of byDir) {
    if (budget && !budget.checkpoint()) {
      budget.omit(dirFiles.map(file => file.path));
      continue;
    }
    for (const file of dirFiles) {
      const text = texts.get(file.path) ?? "";
      const alias = new Map<string, string>();
      for (const imp of scanImports(text, file.path)) {
        const targetDir = importToDir.get(imp.path);
        const name = imp.alias ?? path.posix.basename(imp.path);
        if (targetDir !== undefined) alias.set(name, imp.path);
        if (targetDir === undefined || targetDir === dir) continue;
        edges.push({
          from: packageId(dir),
          to: packageId(targetDir),
          kind: "imports",
          confidence: "inferred",
          file: file.path,
          line: imp.line,
        });
      }
      if (!alias.size) continue;
      for (const match of text.matchAll(/\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*\(/g)) {
        const targetImport = alias.get(match[1] ?? "");
        if (!targetImport) continue;
        const targetDir = importToDir.get(targetImport);
        const symbol = match[2] ?? "";
        const declaration = (byDir.get(targetDir ?? "") ?? []).find((candidate) =>
          (texts.get(candidate.path) ?? "").includes(symbol) && declaredNames(texts.get(candidate.path) ?? "").has(symbol),
        );
        const to = declaration ? `${declaration.path}#${symbol}` : packageId(targetDir ?? "");
        if (declaration) {
          addNode(node(to, "function", declaration.path, 1, "symbol"));
        }
        const line = text.slice(0, match.index ?? 0).split("\n").length;
        edges.push({ from: file.path, to, kind: "calls", confidence: "name-match", file: file.path, line });
      }
    }
  }

  warn("go unavailable; parse-only fallback (inferred imports, name-match calls)");
  return { nodes, edges, unverified: [] };
}
