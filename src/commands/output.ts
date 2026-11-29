import { writeFileSync } from "node:fs";
import type { Adapter } from "../core/adapter.js";
import { analyze, analyzeGraph } from "../core/analyze.js";
import type { AnalyzeOptions } from "../core/analyze.js";
import type { Report } from "../core/model.js";
import { adapters } from "../registry.js";
import { shouldUseColor } from "../render/color.js";
import { renderJson } from "../render/json.js";
import { renderText } from "../render/text.js";

const pendingAdapter: Adapter = {
  id: "typescript",
  claims: file => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file),
  async capabilities() {
    return { available: false, degradedReason: "adapter is unavailable", fidelity: "low", toolchain: null };
  },
  async moduleGraph() { return { nodes: [], edges: [], unverified: [] }; },
  async changedSymbols() { return []; },
  async resolveUses() { return { nodes: [], edges: [], unverified: [] }; },
  async testSelector() { return { isTestFile: () => false, async plan() { return []; } }; },
};
const registry = adapters.some(adapter => adapter.id === pendingAdapter.id) ? adapters : [...adapters, pendingAdapter];

export function analyzeCommand(options: Omit<AnalyzeOptions, "root">) {
  return analyze({ root: process.cwd(), ...options }, registry);
}

export function mapCommand() {
  return analyzeGraph({ root: process.cwd(), mode: { kind: "map" }, runnerGateOpen: false }, registry);
}

export function display(report: Report, options: { json?: boolean; out?: string; top?: number }): void {
  if (options.out !== undefined) writeFileSync(options.out, renderJson(report));
  if (options.json) process.stdout.write(renderJson(report));
  else if (options.out === undefined) process.stdout.write(renderText(report, {
    color: shouldUseColor({ isTTY: !!process.stdout.isTTY, env: process.env }),
    top: options.top ?? 20,
  }));
}
