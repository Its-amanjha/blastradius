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

/** Terminal width the layout is designed for. */
const WIDTH = 100;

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

/** Keep the beginning of a value when it needs shortening. */
function head(value: string, width: number): string {
  return value.length <= width ? value : value.slice(0, Math.max(0, width - 1)) + "…";
}

/** Keep the end of a path when it needs shortening, so file and line stay visible. */
function tail(value: string, width: number): string {
  return value.length <= width ? value : "…" + value.slice(Math.max(0, value.length - width + 1));
}

/** A padded cell whose content always fits the column. */
function cell(value: string, width: number, fromEnd = false): string {
  const room = Math.max(1, width - 2);
  return pad(fromEnd ? tail(value, room) : head(value, room), width);
}

function withCommas(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1);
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

function coverageLabel(test: TestEntry): string {
  return test.sources.includes("coverage") ? " coverage" : "";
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
  const limit = top > 0 ? Math.min(entries.length, top) : entries.length;
  const shown = entries.slice(0, limit);
  const riskWidth = Math.max(0, ...shown.map((e) => e.risk.length)) + 2;
  const symbolWidth = Math.min(Math.max(0, ...shown.map((e) => symbolName(e).length)) + 2, 28);
  // The reason is the point of the line: give it up to 34 columns before paths get the rest.
  const whyRoom = Math.min(Math.max(0, ...shown.map((e) => e.why.length)), 34);
  const fileWidth = Math.min(
    Math.max(0, ...shown.map((e) => location(e).length)) + 2,
    Math.max(16, WIDTH - 2 - riskWidth - symbolWidth - whyRoom),
  );
  const whyWidth = WIDTH - 2 - riskWidth - symbolWidth - fileWidth;

  for (const entry of shown) {
    const labelText = entry.risk.toUpperCase();
    const risk = color
      ? `${ANSI[entry.risk]}${labelText}${ANSI.reset}${" ".repeat(Math.max(0, riskWidth - labelText.length))}`
      : cell(labelText, riskWidth);
    lines.push(
      "  " +
        risk +
        cell(symbolName(entry), symbolWidth) +
        cell(location(entry), fileWidth, true) +
        head(entry.why, whyWidth),
    );
    const via = entry.via[0];
    if (via !== undefined) {
      const prefix = `${" ".repeat(2 + riskWidth)}reached by `;
      const room = Math.max(1, WIDTH - prefix.length);
      if (entry.viaAt === undefined) {
        lines.push(prefix + head(via, room));
      } else {
        // Shorten the location from its start so file and line stay visible.
        const at = `${entry.viaAt.file}:${entry.viaAt.line}`;
        const atText = tail(at, Math.min(at.length, Math.max(12, room - via.length - 2)));
        lines.push(prefix + head(via, Math.max(1, room - atText.length - 2)) + "  " + atText);
      }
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
    const limit = opts.top > 0 ? Math.min(testCount, opts.top) : testCount;
    const shown = report.tests.slice(0, limit);
    const labelReserve = Math.max(
      0,
      ...shown.map((test) => confidenceLabel(test).length + coverageLabel(test).length),
    );
    const fileWidth = Math.min(Math.max(0, ...shown.map((t) => t.file.length)) + 2, 48);
    const reasonWidth = Math.min(
      Math.max(0, ...shown.map((t) => t.reason.length)) + 2,
      36,
      Math.max(8, WIDTH - 2 - fileWidth - labelReserve),
    );
    for (const test of shown) {
      const fixed = confidenceLabel(test) + coverageLabel(test);
      const room = Math.max(1, WIDTH - 2 - fileWidth - reasonWidth);
      const noteRoom = Math.max(0, room - fixed.length);
      const label = fixed + (test.note && noteRoom > 0 ? head(`  ${test.note}`, noteRoom) : "");
      lines.push(
        "  " + cell(test.file, fileWidth, true) + cell(test.reason, reasonWidth) + label,
      );
    }
    const more = testCount - limit;
    if (more > 0) lines.push(`  … and ${more} more. Run them all: br test`);
  }
  lines.push("");

  lines.push(`Can't prove (${report.unverified.length})`);
  if (report.unverified.length > 0) {
    const limit = opts.top > 0 ? Math.min(report.unverified.length, opts.top) : report.unverified.length;
    const shown = report.unverified.slice(0, limit);
    const locations = shown.map((u) => (u.line === undefined ? u.file : `${u.file}:${u.line}`));
    const reasonRoom = Math.min(Math.max(0, ...shown.map((u) => u.reason.length)), 48);
    const width = Math.min(
      Math.max(0, ...locations.map((loc) => loc.length)) + 2,
      Math.max(24, WIDTH - 2 - reasonRoom),
    );
    shown.forEach((item, i) => {
      lines.push("  " + cell(locations[i] ?? "", width, true) + head(item.reason, WIDTH - 2 - width));
    });
    const more = report.unverified.length - limit;
    if (more > 0) lines.push(`  … and ${more} more`);
  }
  lines.push("");

  lines.push(
    `${withCommas(report.stats.files)} ${plural(report.stats.files, "file", "files")} · ${withCommas(report.stats.links)} ${plural(report.stats.links, "link", "links")} · ${seconds(report.stats.ms)}s`,
  );

  return lines.join("\n") + "\n";
}
