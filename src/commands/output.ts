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
  return report;
}
