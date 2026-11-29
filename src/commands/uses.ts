import { analyzeCommand, display } from "./output.js";

export async function runUses(target: string, depth?: number, json?: boolean): Promise<number> {
  const report = await analyzeCommand({ mode: { kind: "uses", target }, maxDepth: depth, runnerGateOpen: false });
  display(report, { json });
  return 0;
}
