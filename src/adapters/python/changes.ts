/**
 * `changedSymbols` for Python: map diff hunks to the innermost def/class, then classify the
 * change with the helper's canonical `signature` (signature vs body) plus added/deleted.
 *
 * Old revisions are parsed from `git show` text through the helper's `sources` extension, so
 * nothing is written to disk and the analysed project is never executed.
 */

import type { AdapterContext, FileDiff, FileRef } from "../../core/adapter.js";
import path from "node:path";
import { hashFile } from "../../core/discover.js";
import type { ChangedSymbol, ChangeType, NodeKind } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import { isTestFile } from "./modules.js";
import type { FileFacts, PyDecl } from "./facts.js";
import { historicalSources, loadFacts, oldSourcePath } from "./facts.js";
import { nodeKindOf, isStub } from "./project.js";
import type { PythonToolchain } from "./toolchain.js";

type Range = [number, number];

interface DeclSpan {
  qualname: string;
  decl: PyDecl;
  /** First line of the declaration, decorators included. */
  start: number;
}

function spans(facts: FileFacts | null): DeclSpan[] {
  if (!facts) return [];
  return facts.decls.map((decl) => ({
    qualname: decl.qualname,
    decl,
    start: Math.min(decl.line, ...(decl.decoratorLines.length > 0 ? decl.decoratorLines : [decl.line])),
  }));
}

/** Innermost declaration whose [start, endLine] overlaps the hunk. */
function innermost(list: DeclSpan[], range: Range): DeclSpan | null {
  let best: DeclSpan | null = null;
  for (const span of list) {
    if (span.start > range[1] || span.decl.endLine < range[0]) continue;
    if (!best || span.start >= best.start) best = span;
  }
  return best;
}

function collectByQualname(
  diff: FileDiff,
  oldFacts: FileFacts | null,
  newFacts: FileFacts | null,
): Map<string, { hunks: Range[]; oldSpan: DeclSpan | null; newSpan: DeclSpan | null }> {
  const oldSpans = spans(oldFacts);
  const newSpans = spans(newFacts);
  const byKey = new Map<string, { hunks: Range[]; oldSpan: DeclSpan | null; newSpan: DeclSpan | null }>();

  const add = (key: string, range: Range, oldSpan: DeclSpan | null, newSpan: DeclSpan | null): void => {
    const entry = byKey.get(key) ?? { hunks: [], oldSpan, newSpan };
    entry.hunks.push(range);
    if (oldSpan && !entry.oldSpan) entry.oldSpan = oldSpan;
    if (newSpan && !entry.newSpan) entry.newSpan = newSpan;
    byKey.set(key, entry);
  };

  for (const hunk of diff.hunks) {
    // A hunk with no new lines (or any hunk of a deleted file) belongs to the old text; the
    // other side is found by qualname so signature-vs-body comparison still works.
    const deletionOnly = diff.status === "deleted" || (hunk.newLines === 0 && hunk.oldLines > 0);
    const range: Range = deletionOnly
      ? [hunk.oldStart, hunk.oldLines > 0 ? hunk.oldStart + hunk.oldLines - 1 : hunk.oldStart]
      : [hunk.newStart, hunk.newLines > 0 ? hunk.newStart + hunk.newLines - 1 : hunk.newStart];
    const refSpan = deletionOnly ? innermost(oldSpans, range) : innermost(newSpans, range);
    const counterpart = refSpan
      ? pickCounterpart(deletionOnly ? newSpans : oldSpans, refSpan)
      : null;
    const oldSpan = deletionOnly ? refSpan : counterpart;
    const newSpan = deletionOnly ? counterpart : refSpan;
    const key = newSpan?.qualname ?? oldSpan?.qualname ?? "";
    add(key, range, oldSpan, newSpan);
    for (const span of oldSpans) {
      if (span.start >= hunk.oldStart && span.start < hunk.oldStart + hunk.oldLines &&
        !pickCounterpart(newSpans, span) && span !== oldSpan) {
        add(span.qualname, [hunk.oldStart, hunk.oldStart + hunk.oldLines - 1], span, null);
      }
    }
  }
  return byKey;
}

/**
 * The same declaration on the other revision. `@t.overload` stubs and the implementation share a
 * qualname, so the stub must not be compared with the implementation: prefer the same shape (a
 * declaration with a body against one with a body) and then the nearest line.
 */
function pickCounterpart(spans: DeclSpan[], ref: DeclSpan): DeclSpan | null {
  const same = spans.filter((span) => span.qualname === ref.qualname);
  if (same.length === 0) return null;
  const refBody = !isStub(ref.decl);
  const matching = same.filter((span) => !isStub(span.decl) === refBody);
  const pool = matching.length > 0 ? matching : same;
  return pool.reduce((best, span) =>
    Math.abs(span.start - ref.start) < Math.abs(best.start - ref.start) ? span : best,
  );
}

function classify(
  diff: FileDiff,
  key: string,
  oldSpan: DeclSpan | null,
  newSpan: DeclSpan | null,
): ChangeType {
  if (diff.status === "deleted") return "deleted";
  if (key === "") return diff.status === "added" ? "added" : "body";
  if (!oldSpan) return "added";
  if (!newSpan) return "deleted";
  const oldDecl = oldSpan.decl;
  const newDecl = newSpan.decl;
  if (oldDecl.signature !== newDecl.signature) return "signature";
  if (oldDecl.decorators.join("|") !== newDecl.decorators.join("|")) return "signature";
  return "body";
}

function kindOf(decl: DeclSpan | null, file: string): NodeKind {
  return decl ? nodeKindOf(decl.decl, isTestFile(file)) : "file";
}

function exportedOf(decl: DeclSpan | null, file: string): boolean {
  if (!decl) return false;
  return !decl.decl.name.startsWith("_") && !isTestFile(file);
}

/** File name for module-level changes (the report schema requires a non-empty `symbol`). */
function baseName(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

function mergeHunks(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Range[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], range[1]);
      continue;
    }
    out.push([range[0], range[1]]);
  }
  return out;
}

/**
 * Per-diff facts for both revisions, reusing the module scan's prepared batch.
 */
function readFacts(
  toolchain: PythonToolchain,
  ctx: AdapterContext,
  diffs: FileDiff[],
  known?: ReadonlyMap<string, FileRef>,
): { old: Map<string, FileFacts>; current: Map<string, FileFacts> } {
  const old = new Map<string, FileFacts>();
  const current = new Map<string, FileFacts>();
  const refs = diffs.flatMap(diff => {
    if (diff.status === "deleted") return [];
    const ref = known?.get(diff.file);
    if (ref) return [ref];
    const abs = path.join(ctx.root, diff.file);
    const hash = hashFile(abs);
    return hash ? [{ path: diff.file, abs, hash }] : [];
  });
  const { facts } = loadFacts(toolchain, refs, ctx, [], historicalSources(diffs));
  for (const diff of diffs) {
    const before = facts.get(oldSourcePath(diff.file));
    const after = facts.get(diff.file);
    if (before) old.set(diff.file, before);
    if (after) current.set(diff.file, after);
  }
  return { old, current };
}

/** Never throws: a file that cannot be read or parsed simply contributes no symbols. */
export function changedSymbolsFor(
  toolchain: PythonToolchain,
  diffs: FileDiff[],
  ctx: AdapterContext,
  known?: ReadonlyMap<string, FileRef>,
): ChangedSymbol[] {
  const py = diffs.filter((diff) => diff.file.endsWith(".py"));
  if (py.length === 0) return [];
  const { old, current } = readFacts(toolchain, ctx, py, known);
  const out: ChangedSymbol[] = [];

  for (const diff of py) {
    const oldFacts = old.get(diff.file) ?? null;
    const newFacts = diff.status === "deleted" ? null : current.get(diff.file) ?? null;
    if (diff.status !== "deleted" && (newFacts === null || newFacts.error !== null)) {
      // Unparseable new revision: still report the file so the change is not lost.
      out.push({
        id: diff.file,
        file: diff.file,
        line: diff.hunks[0]?.newStart ?? 1,
        symbol: baseName(diff.file),
        kind: "file",
        language: "python",
        exported: false,
        changeType: diff.status === "added" ? "added" : "body",
        hunks: mergeHunks(diff.hunks.map((h): Range => [h.newStart, Math.max(h.newStart, h.newStart + h.newLines - 1)])),
      });
      continue;
    }

    const byKey = collectByQualname(diff, oldFacts, newFacts);
    for (const [key, entry] of byKey) {
      const changeType = classify(diff, key, entry.oldSpan, entry.newSpan);
      const decl = entry.newSpan ?? entry.oldSpan;
      const line = decl ? decl.decl.line : (entry.hunks[0]?.[0] ?? 1);
      out.push({
        id: key === "" ? diff.file : `${diff.file}#${key}`,
        file: diff.file,
        line,
        symbol: key === "" ? baseName(diff.file) : key,
        kind: kindOf(decl, diff.file),
        language: "python",
        exported: exportedOf(decl, diff.file),
        changeType,
        hunks: mergeHunks(entry.hunks),
      });
    }
  }

  return out.sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line || compareStrings(a.symbol, b.symbol));
}

