import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { drainCacheWarnings } from "../core/cache.js";
import { analyze, analyzeGraph } from "../core/analyze.js";
import type { AnalyzeOptions } from "../core/analyze.js";
import type { Report } from "../core/model.js";

export function analyzeCommand(options: Omit<AnalyzeOptions, "root">) {
  return analyze({ root: process.cwd(), ...options });
}

export function mapCommand() {
  return analyzeGraph({ root: process.cwd(), mode: { kind: "map" }, runnerGateOpen: false });
}

function warningsFor(report: Report): string[] {
  const notes = drainCacheWarnings();
  const map = path.join(report.source.root, ".blastradius", "coverage-map.json");
  if (existsSync(map)) {
    try {
      JSON.parse(readFileSync(map, "utf8"));
    } catch {
      notes.push("coverage: .blastradius/coverage-map.json could not be read; ignoring it. Run br coverage collect to rebuild it.");
    }
  }
  return [...new Set(notes)];
}

export async function display(analysis: Promise<Report>, options: { json?: boolean; out?: string; top?: number }):
  Promise<Report> {
  if (options.json || options.out !== undefined) {
    const [report, { renderJson }] = await Promise.all([analysis, import("../render/json.js")]);
    for (const note of warningsFor(report)) process.stderr.write(note + "\n");
    const text = renderJson(report);
    if (options.out !== undefined) writeFileSync(options.out, text);
    if (options.json) process.stdout.write(text);
    return report;
  }
  const [report, { renderText }, { shouldUseColor }] = await Promise.all([
    analysis, import("../render/text.js"), import("../render/color.js"),
  ]);
  for (const note of warningsFor(report)) process.stderr.write(note + "\n");
  if (
    report.source.languages.length === 0 &&
    report.affected.length === 0 &&
    report.tests.length === 0 &&
    report.unverified.length === 0
  ) {
    process.stdout.write("Nothing to analyse: no supported files or changes.\n");
    return report;
  }
  process.stdout.write(renderText(report, {
    color: shouldUseColor({ isTTY: !!process.stdout.isTTY, env: process.env }),
    top: options.top ?? 20,
  }));
  const tip = coverageTip(report);
  if (tip) process.stderr.write(tip + "\n");
  return report;
}

/**
 * Reading code alone can't follow every path (a test that sends a real HTTP request into the
 * server, for one). One `br coverage collect` adds the tests that really ran the changed lines,
 * and on fixture-heavy suites it is the difference between most and nearly all. Few people find
 * the command on their own, so a text run that suggested tests without coverage says so once
 * per run, on stderr. `BLASTRADIUS_NO_TIPS=1` silences it.
 */
export function coverageTip(report: Report, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.BLASTRADIUS_NO_TIPS === "1" || env.BLASTRADIUS_DISABLE_COVERAGE === "1") return null;
  if (report.changed.length === 0) return null;
  if (existsSync(path.join(report.source.root, ".blastradius", "coverage-map.json"))) return null;
  return "Tip: run `br coverage collect` once to also use the tests that really ran these lines (more complete answers).";
}
