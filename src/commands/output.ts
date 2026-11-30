import { writeFileSync } from "node:fs";
import { analyze, analyzeGraph } from "../core/analyze.js";
import type { AnalyzeOptions } from "../core/analyze.js";
import type { Report } from "../core/model.js";

export function analyzeCommand(options: Omit<AnalyzeOptions, "root">) {
  return analyze({ root: process.cwd(), ...options });
}

export function mapCommand() {
  return analyzeGraph({ root: process.cwd(), mode: { kind: "map" }, runnerGateOpen: false });
}

export async function display(analysis: Promise<Report>, options: { json?: boolean; out?: string; top?: number }):
  Promise<Report> {
  if (options.json || options.out !== undefined) {
    const [report, { renderJson }] = await Promise.all([analysis, import("../render/json.js")]);
    const text = renderJson(report);
    if (options.out !== undefined) writeFileSync(options.out, text);
    if (options.json) process.stdout.write(text);
    return report;
  }
  const [report, { renderText }, { shouldUseColor }] = await Promise.all([
    analysis, import("../render/text.js"), import("../render/color.js"),
  ]);
  process.stdout.write(renderText(report, {
    color: shouldUseColor({ isTTY: !!process.stdout.isTTY, env: process.env }),
    top: options.top ?? 20,
  }));
  return report;
}
