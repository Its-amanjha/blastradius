import { loadRunners } from "../core/analyze.js";
import { analyzeCommand } from "./output.js";

export async function runTest(dryRun: boolean, runnerArgs: string[]): Promise<number> {
  const report = await analyzeCommand({ mode: { kind: "changed", ref: "HEAD" }, runnerGateOpen: true });
  const runners = await loadRunners();
  if (!runners) throw new Error("Test selection and execution are unavailable.");
  return runners.runTests(report.tests, { root: report.source.root, dryRun, runnerArgs });
}
