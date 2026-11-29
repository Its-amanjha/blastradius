/**
 * Deterministic JSON renderer (PRD §4.3, contract C5).
 *
 * `renderJson(report)` is a pure function: no I/O, no analysis, no language-specific code
 * (`language` is an opaque string), and it never mutates its input. It returns the report
 * serialised with a 2-space indent and a trailing newline, conforming to
 * `schema/report.schema.json`:
 *
 *   - object keys follow the schema's property order;
 *   - every array is sorted, so shuffling the input produces the same bytes;
 *   - no source contents, and no absolute path anywhere except `source.root`.
 */

import type {
  AffectedEntry,
  ChangedSymbol,
  Report,
  Risk,
  TestEntry,
  Unverified,
} from "../core/model.js";

/** Lexicographic comparison for strings (deterministic, locale-independent). */
function cmpStr(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function cmpNum(a: number, b: number): number {
  return a - b;
}

/** Tie-break-free comparison chain: first non-zero wins. */
function cmp(...parts: number[]): number {
  for (const part of parts) {
    if (part !== 0) return part;
  }
  return 0;
}

const RISK_ORDER: Record<Risk, number> = { high: 0, med: 1, low: 2 };

function cmpRisk(a: Risk, b: Risk): number {
  return RISK_ORDER[a] - RISK_ORDER[b];
}

/** `changed`: by file, then line, then symbol, then id. */
function renderChanged(item: ChangedSymbol): Record<string, unknown> {
  return {
    id: item.id,
    file: item.file,
    line: item.line,
    symbol: item.symbol,
    kind: item.kind,
    language: item.language,
    exported: item.exported,
    changeType: item.changeType,
    hunks: [...item.hunks].sort((a, b) => cmpNum(a[0], b[0]) || cmpNum(a[1], b[1])),
  };
}

/** `affected`: by risk tier, then distance, then file, then line, then symbol, then id. */
function renderAffected(item: AffectedEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: item.id,
    parent: item.parent,
    symbol: item.symbol,
    file: item.file,
    line: item.line,
    kind: item.kind,
    language: item.language,
    granularity: item.granularity,
    distance: item.distance,
    risk: item.risk,
    confidence: item.confidence,
    why: item.why,
    via: [...item.via].sort(cmpStr),
  };
  if (item.viaAt !== undefined) {
    out.viaAt = { file: item.viaAt.file, line: item.viaAt.line };
  }
  return out;
}

/** `tests`: by file, then command, then reason. */
function renderTest(item: TestEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {
    file: item.file,
    reason: item.reason,
    confidence: item.confidence,
    language: item.language,
    command: item.command,
    validated: item.validated,
  };
  if (item.validatedReason !== undefined) out.validatedReason = item.validatedReason;
  if (item.note !== undefined) out.note = item.note;
  out.sources = [...item.sources].sort(cmpStr);
  return out;
}

/** `unverified`: by file, then line (a whole-file entry sorts first), then reason, then language. */
function renderUnverified(item: Unverified): Record<string, unknown> {
  if (item.line !== undefined) {
    return { file: item.file, line: item.line, reason: item.reason, language: item.language };
  }
  return { file: item.file, reason: item.reason, language: item.language };
}

function sortChanged(items: readonly ChangedSymbol[]): Record<string, unknown>[] {
  return [...items]
    .sort((a, b) =>
      cmp(cmpStr(a.file, b.file), cmpNum(a.line, b.line), cmpStr(a.symbol, b.symbol), cmpStr(a.id, b.id)),
    )
    .map(renderChanged);
}

function sortAffected(items: readonly AffectedEntry[]): Record<string, unknown>[] {
  return [...items]
    .sort((a, b) =>
      cmp(
        cmpRisk(a.risk, b.risk),
        cmpNum(a.distance, b.distance),
        cmpStr(a.file, b.file),
        cmpNum(a.line, b.line),
        cmpStr(a.symbol, b.symbol),
        cmpStr(a.id, b.id),
      ),
    )
    .map(renderAffected);
}

function sortTests(items: readonly TestEntry[]): Record<string, unknown>[] {
  return [...items]
    .sort((a, b) => cmp(cmpStr(a.file, b.file), cmpStr(a.command, b.command), cmpStr(a.reason, b.reason)))
    .map(renderTest);
}

function sortUnverified(items: readonly Unverified[]): Record<string, unknown>[] {
  return [...items]
    .sort((a, b) =>
      cmp(
        cmpStr(a.file, b.file),
        cmpNum(a.line ?? 0, b.line ?? 0),
        cmpStr(a.reason, b.reason),
        cmpStr(a.language, b.language),
      ),
    )
    .map(renderUnverified);
}

/** Render a `Report` as deterministic JSON: schema key order, sorted arrays, 2-space indent,
 *  trailing newline. Does not mutate `report`. */
export function renderJson(report: Report): string {
  const out = {
    tool: report.tool,
    version: report.version,
    source: {
      root: report.source.root,
      sha: report.source.sha,
      dirty: report.source.dirty,
      ref: report.source.ref,
      languages: [...report.source.languages].sort(cmpStr),
    },
    changedFiles: [...report.changedFiles].sort(cmpStr),
    changed: sortChanged(report.changed),
    affected: sortAffected(report.affected),
    tests: sortTests(report.tests),
    unverified: sortUnverified(report.unverified),
    warnings: [...report.warnings].sort(cmpStr),
    stats: {
      files: report.stats.files,
      symbols: report.stats.symbols,
      links: report.stats.links,
      ms: report.stats.ms,
      testsTotal: report.stats.testsTotal,
      testsTotalSource: report.stats.testsTotalSource,
    },
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}
