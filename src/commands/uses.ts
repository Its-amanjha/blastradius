import { analyzeCommand, display } from "./output.js";

export async function runUses(target: string, depth?: number, json?: boolean): Promise<number> {
  await display(analyzeCommand({ mode: { kind: "uses", target }, maxDepth: depth, runnerGateOpen: false }), { json });
  return 0;
}
