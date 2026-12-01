import { readFileSync } from "node:fs";
import path from "node:path";
import type { AdapterContext, FileDiff } from "../../core/adapter.js";
import type { ChangedSymbol } from "../../core/model.js";
import { Declarations, fileNode, parse } from "./syntax.js";

export function changedSymbols(diffs: FileDiff[], ctx: AdapterContext): ChangedSymbol[] {
  const result = new Map<string, ChangedSymbol>();
  for (const diff of diffs) {
    let text = "";
    if (diff.status !== "deleted") {
      try { text = readFileSync(path.join(ctx.root, diff.file), "utf8"); }
      catch (error) { ctx.warn(`Cannot read ${diff.file}: ${(error as NodeJS.ErrnoException).code ?? "read failed"}`); }
    }
    const current = new Declarations(parse(diff.file, text), diff.file).all();
    const oldFile = diff.oldFile ?? diff.file;
    const prior = new Declarations(parse(oldFile, diff.oldText ?? ""), diff.file).all();
    const byID = (decls: typeof current) => new Map(decls.map(decl => [decl.node.id, decl]));
    const after = byID(current);
    const before = byID(prior);
    for (const hunk of diff.hunks) for (const oldSide of [false, true]) {
      if (oldSide && !hunk.oldLines || !oldSide && !hunk.newLines) continue;
      const deletedRange = oldSide;
      const start = deletedRange ? hunk.oldStart : hunk.newStart;
      const count = deletedRange ? hunk.oldLines : hunk.newLines;
      const decls = deletedRange ? prior : current;
      const selected = new Set<ReturnType<typeof fileNode>>();
      for (let line = Math.max(1, start); line < start + count; line++) {
        let innermost: (typeof current)[number] | undefined;
        for (const decl of decls) {
          if (decl.node.line <= line && (decl.node.endLine ?? 0) >= line &&
            (!innermost || decl.ast.pos >= innermost.ast.pos && decl.ast.end <= innermost.ast.end)) innermost = decl;
        }
        selected.add(innermost?.node ?? fileNode(diff.file));
      }
      if (!selected.size) selected.add(fileNode(diff.file));
      for (const decl of prior) {
        if (oldSide && !after.has(decl.node.id) && decl.node.line >= start && decl.node.line < start + count) {
          selected.add(decl.node);
        }
      }
      for (const selectedNode of selected) {
        if (oldSide && hunk.newLines && (selectedNode.granularity === "file" || after.has(selectedNode.id))) continue;
        if (oldSide && selectedNode.granularity === "file" &&
          prior.some(decl => !after.has(decl.node.id) && decl.node.line >= start && decl.node.line < start + count)) continue;
        const previous = before.get(selectedNode.id);
        const next = after.get(selectedNode.id);
        const node = next?.node ?? { ...selectedNode, file: diff.file };
        const changeType = node.granularity === "file" ? "body" :
          !next ? "deleted" : !previous ? (diff.oldText === undefined &&
            ["modified", "renamed"].includes(diff.status) ? "body" : "added") :
          previous.header !== next.header ? "signature" : "body";
        const change = result.get(node.id) ?? { id: node.id, file: node.file, line: node.line,
          symbol: node.name, kind: node.kind, language: node.language, exported: node.exported ?? false,
          changeType, hunks: [] };
        const range: [number, number] = [Math.max(1, start), Math.max(1, start + count - 1)];
        if (!change.hunks.some(([a, b]) => a === range[0] && b === range[1])) change.hunks.push(range);
        result.set(node.id, change);
      }
    }
  }
  return [...result.values()].sort((a, b) => a.id.localeCompare(b.id));
}
