import { writeFileSync } from "node:fs";
import path from "node:path";
import { renderHtml } from "../render/html.js";
import { analyzeCommand } from "./output.js";

export async function runReport(out = "blastradius-report.html"): Promise<number> {
  const report = await analyzeCommand({ mode: { kind: "changed", ref: "HEAD" }, runnerGateOpen: false });
  const target = path.resolve(out);
  writeFileSync(target, renderHtml(report));
  process.stdout.write(target + "\n");
  return 0;
}
