/**
 * Terminal text renderer for the Report data model (contract C5).
 *
 * Pure: no I/O, no analysis, no language-specific branches. The only branching
 * on node shape is by `granularity`, which the contract explicitly allows.
 */

import type { AffectedEntry, Report, Risk, TestEntry } from "../core/model.js";

export interface TextOptions {
  color: boolean;
  top: number;
}

const ANSI = {
  high: "\x1b[31m", // red
  med: "\x1b[33m", // yellow
  low: "\x1b[2m", // dim
  reset: "\x1b[0m",
} as const;

const RISK_ORDER: Record<Risk, number> = { high: 0, med: 1, low: 2 };

/** Only callable node names get parentheses in the affected list. */
const CALLABLE_KINDS: ReadonlySet<AffectedEntry["kind"]> = new Set([
  "function",
  "method",
  "component",
  "hook",
]);

function plural(count: number, singular: string, multiple: string): string {
  return count === 1 ? singular : multiple;
}

/** Lexicographic comparison that does not depend on the machine's locale. */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pad(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - value.length));
}

function withCommas(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1);
}

function riskLabel(risk: Risk, color: boolean): string {
  const label = risk.toUpperCase();
  if (!color) return label;
  return `${ANSI[risk]}${label}${ANSI.reset}`;
}

function confidenceLabel(test: TestEntry): string {
  let label: string;
  switch (test.confidence) {
    case "resolved":
      label = "proven";
      break;
    case "inferred":
      label = "inferred";
      break;
    default: // name-match | unknown
      label = "unproven";
      break;
  }
  return test.validated === "paths" ? `${label} unvalidated` : label;
}

function symbolName(entry: AffectedEntry): string {
  if (entry.symbol.endsWith("()")) return entry.symbol;
  return CALLABLE_KINDS.has(entry.kind) ? `${entry.symbol}()` : entry.symbol;
}

function location(entry: AffectedEntry): string {
  return `${entry.file}:${entry.line}`;
}

function compareAffected(a: AffectedEntry, b: AffectedEntry): number {
  return (
    RISK_ORDER[a.risk] - RISK_ORDER[b.risk] ||
    a.distance - b.distance ||
    cmp(a.file, b.file) ||
    a.line - b.line ||
    cmp(symbolName(a), symbolName(b)) ||
    cmp(a.id, b.id)
  );
}

function renderAffected(entries: AffectedEntry[], color: boolean, top: number): string[] {
  const lines: string[] = [];
  const riskWidth = Math.max(0, ...entries.map((e) => e.risk.length)) + 2;
  const symbolWidth = Math.max(0, ...entries.map((e) => symbolName(e).length)) + 2;
  const fileWidth = Math.max(0, ...entries.map((e) => location(e).length)) + 2;

  const limit = top >= 0 ? Math.min(entries.length, top) : entries.length;
  for (const entry of entries.slice(0, limit)) {
    lines.push(
      "  " +
        pad(riskLabel(entry.risk, color), riskWidth) +
        pad(symbolName(entry), symbolWidth) +
        pad(location(entry), fileWidth) +
        entry.why,
    );
    const via = entry.via[0];
    if (via !== undefined) {
      const at = entry.viaAt ? `  ${entry.viaAt.file}:${entry.viaAt.line}` : "";
      lines.push(`${" ".repeat(2 + riskWidth)}reached by ${via}${at}`);
    }
  }
  const more = entries.length - limit;
  if (more > 0) lines.push(`  … and ${more} more`);
  return lines;
}

export function renderText(report: Report, opts: TextOptions): string {
  const affected = [...report.affected].sort(compareAffected);
  const packageMode =
    affected.length > 0 && affected.every((entry) => entry.granularity === "package");

  const languages = report.source.languages;
  const language = languages.length === 1 ? (languages[0] ?? "mixed") : "mixed";

  const lines: string[] = [];

  const changedCount = report.changedFiles.length;
  lines.push(
    `${changedCount} ${plural(changedCount, "file", "files")} changed since ${report.source.ref}`,
  );
  for (const file of report.changedFiles) lines.push(`  ${file}`);
  lines.push("");

  if (packageMode) {
    const modules = new Set(
      affected.map((entry) => entry.symbol.split("/")[0] ?? entry.symbol),
    );
    lines.push(
      `Blast radius: ${affected.length} ${plural(affected.length, "package", "packages")} across ${modules.size} ${plural(modules.size, "module", "modules")}   [${language}]`,
    );
  } else {
    const files = new Set(affected.map((entry) => entry.file));
    lines.push(
      `Blast radius: ${affected.length} ${plural(affected.length, "symbol", "symbols")} across ${files.size} ${plural(files.size, "file", "files")}   [${language}]`,
    );
  }
  lines.push("");

  lines.push(...renderAffected(affected, opts.color, opts.top));
  lines.push("");

  const testCount = report.tests.length;
  lines.push(
    packageMode
      ? `Tests to run: ${testCount} ${plural(testCount, "package", "packages")} of ${report.stats.testsTotal}`
      : `Tests to run: ${testCount} of ${report.stats.testsTotal}`,
  );
  if (testCount > 0) {
    const fileWidth = Math.max(0, ...report.tests.map((t) => t.file.length)) + 2;
    const reasonWidth = Math.max(0, ...report.tests.map((t) => t.reason.length)) + 2;
    for (const test of report.tests) {
      lines.push(
        "  " +
          pad(test.file, fileWidth) +
          pad(test.reason, reasonWidth) +
          confidenceLabel(test) +
          (test.note ? `  ${test.note}` : ""),
      );
    }
  }
  lines.push("");

  lines.push(`Can't prove (${report.unverified.length})`);
  if (report.unverified.length > 0) {
    const locations = report.unverified.map((u) =>
      u.line === undefined ? u.file : `${u.file}:${u.line}`,
    );
    const width = Math.max(0, ...locations.map((loc) => loc.length)) + 2;
    report.unverified.forEach((item, i) => {
      lines.push(`  ${pad(locations[i] ?? "", width)}${item.reason}`);
    });
  }
  lines.push("");

  lines.push(
    `${withCommas(report.stats.files)} ${plural(report.stats.files, "file", "files")} · ${withCommas(report.stats.links)} ${plural(report.stats.links, "link", "links")} · ${seconds(report.stats.ms)}s`,
  );

  return lines.join("\n") + "\n";
}
