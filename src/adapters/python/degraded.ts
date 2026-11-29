/**
 * Degraded mode (PRD §5.2, brief §7): no usable Python interpreter.
 *
 * A line scanner reads top-level `import` / `from ... import ...` statements and def/class
 * lines. Import edges are `inferred`, calls are `name-match` only, and nothing throws.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileRef } from "../../core/adapter.js";
import type { GraphEdge, GraphNode, NodeId } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import type { PyImport } from "./facts.js";
import { isConftest, isTestFile, ModuleIndex } from "./modules.js";
import type { Targets } from "./resolve.js";

export interface ScannedDecl {
  qualname: string;
  name: string;
  kind: "function" | "class" | "method";
  line: number;
}

export interface ScannedFile {
  imports: PyImport[];
  decls: ScannedDecl[];
  calls: Array<{ line: number; name: string }>;
}

const IMPORT_RE = /^import\s+(.+?)\s*(?:#.*)?$/;
const FROM_RE = /^from\s+(\.*)\s*([A-Za-z_][\w.]*)?\s+import\s+\(?\s*(.+?)\s*\)?\s*(?:#.*)?$/;
const DEF_RE = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/;
const CLASS_RE = /^(\s*)class\s+([A-Za-z_]\w*)/;
const CALL_RE = /\b([A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*)\s*\(/g;
const NOT_CALLS = new Set(["def", "class", "if", "elif", "while", "for", "with", "return", "import", "from", "except", "assert", "lambda", "yield", "print"]);

function stripComment(line: string): string {
  const idx = line.indexOf("#");
  return idx < 0 ? line : line.slice(0, idx);
}

function parseNames(text: string): Array<{ name: string; asname: string | null }> {
  const out: Array<{ name: string; asname: string | null }> = [];
  for (const part of text.split(",")) {
    const piece = part.trim();
    if (piece === "" || piece === "*") continue;
    const match = /^([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(piece);
    if (match) out.push({ name: match[1]!, asname: match[2] ?? null });
  }
  return out;
}

/** One file, line by line: imports, declarations, call names. Never throws. */
export function scanSource(text: string): ScannedFile {
  const imports: PyImport[] = [];
  const decls: ScannedDecl[] = [];
  const calls: Array<{ line: number; name: string }> = [];
  const stack: Array<{ indent: number; qualname: string; kind: "function" | "class" }> = [];

  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const line = stripComment(raw);
    if (line.trim() === "") continue;
    const lineNo = index + 1;

    const from = FROM_RE.exec(line);
    if (from) {
      const level = from[1]!.length;
      const module = from[2] ?? null;
      const names = parseNames(from[3]!);
      const star = /\*\s*$/.test(from[3]!);
      imports.push({ line: lineNo, module, level, names: star ? [] : names, star, scope: "module" });
      continue;
    }
    const plain = IMPORT_RE.exec(line);
    if (plain && !line.startsWith(" ")) {
      for (const name of parseNames(plain[1]!)) {
        imports.push({
          line: lineNo,
          module: name.name,
          level: 0,
          names: [{ name: name.name, asname: name.asname }],
          star: false,
          scope: "module",
        });
      }
      continue;
    }

    const def = DEF_RE.exec(line) ?? CLASS_RE.exec(line);
    if (def) {
      const indent = def[1]!.length;
      const name = def[2]!;
      const isClass = CLASS_RE.test(line);
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
      const prefix = stack.length > 0 ? `${stack[stack.length - 1]!.qualname}.` : "";
      const qualname = `${prefix}${name}`;
      decls.push({ qualname, name, kind: isClass ? "class" : stack.length > 0 && stack[stack.length - 1]!.kind === "class" ? "method" : "function", line: lineNo });
      stack.push({ indent, qualname, kind: isClass ? "class" : "function" });
      continue;
    }

    if (/^\s/.test(line)) {
      // Calls inside a body only; indentation is enough for a fallback.
    }
    CALL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CALL_RE.exec(line)) !== null) {
      const name = match[1]!;
      if (NOT_CALLS.has(name)) continue;
      calls.push({ line: lineNo, name });
    }
  }
  return { imports, decls, calls };
}

export function readSource(root: string, rel: string): string | null {
  try {
    return readFileSync(path.join(root, ...rel.split("/")), "utf8");
  } catch {
    return null;
  }
}

export interface DegradedGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  unverified: Array<{ file: string; line?: number; reason: string; language: string }>;
}

/** File nodes plus `imports` edges (inferred) from the line scanner. */
export function degradedModuleGraph(files: FileRef[], root: string): DegradedGraph {
  const index = ModuleIndex.build(files.map((f) => f.path));
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const unverified: DegradedGraph["unverified"] = [];

  for (const ref of files) {
    const info = index.get(ref.path);
    nodes.push({
      id: ref.path,
      kind: "file",
      name: info?.name ?? ref.path,
      language: "python",
      file: ref.path,
      line: 1,
      granularity: "file",
    });
    const text = readSource(root, ref.path);
    if (text === null) continue;
    const scanned = scanSource(text);
    for (const imp of scanned.imports) {
      const target = index.resolve(ref.path, imp.module, imp.level);
      if (!target) {
        if (imp.level > 0) unverified.push({ file: ref.path, line: imp.line, reason: "unresolved relative import (no Python helper)", language: "python" });
        continue;
      }
      if (target.file === ref.path) continue;
      edges.push({
        from: ref.path,
        to: target.file,
        kind: "imports",
        confidence: "inferred",
        file: ref.path,
        line: imp.line,
      });
    }
  }
  return { nodes, edges, unverified };
}

/** Declaration nodes plus `name-match` call edges; never resolves imports. */
export function degradedResolveUses(files: FileRef[], root: string, targets: Targets): DegradedGraph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const seen = new Set<NodeId>();

  for (const ref of files) {
    const text = readSource(root, ref.path);
    if (text === null) continue;
    const scanned = scanSource(text);
    const testFile = isTestFile(ref.path);
    for (const decl of scanned.decls) {
      const id = `${ref.path}#${decl.qualname}`;
      const kind = decl.kind === "class" ? "class" : testFile && decl.name.startsWith("test") ? "test" : decl.kind;
      const node: GraphNode = {
        id,
        kind,
        name: decl.name,
        language: "python",
        file: ref.path,
        line: decl.line,
        exported: !decl.name.startsWith("_") && !testFile && !isConftest(ref.path),
        isTest: kind === "test",
        granularity: "symbol",
      };
      if (!seen.has(id)) {
        seen.add(id);
        nodes.push(node);
      }
    }
  }

  for (const ref of files) {
    const text = readSource(root, ref.path);
    if (text === null) continue;
    for (const call of scanSource(text).calls) {
      for (const id of targets.byName.get(call.name) ?? []) {
        if (!targets.ids.has(id) || id.startsWith(`${ref.path}#`)) continue;
        const targetFile = id.slice(0, id.lastIndexOf("#"));
        if (targetFile === ref.path) continue;
        edges.push({
          from: ref.path,
          to: id,
          kind: "calls",
          confidence: "name-match",
          file: ref.path,
          line: call.line,
        });
      }
    }
  }
  return { nodes, edges, unverified: [] };
}

export function sortDegraded(graph: DegradedGraph): DegradedGraph {
  return {
    nodes: [...graph.nodes].sort((a, b) => compareStrings(a.id, b.id)),
    edges: [...graph.edges].sort(
      (a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || a.line - b.line,
    ),
    unverified: [...graph.unverified].sort((a, b) => compareStrings(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0)),
  };
}
