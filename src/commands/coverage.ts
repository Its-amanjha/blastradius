import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { collectCoverage } from "../coverage/collect.js";

export function runCoverage(language?: string): number {
  const map = path.join(process.cwd(), ".blastradius", "coverage-map.json");
  if (existsSync(map)) {
    try {
      JSON.parse(readFileSync(map, "utf8"));
    } catch {
      process.stderr.write("coverage: .blastradius/coverage-map.json could not be read; ignoring it and rebuilding.\n");
    }
  }
  if (language !== undefined && language !== "py" && language !== "ts" && language !== "go") {
    throw new Error("Coverage --lang must be ts, py or go.");
  }
  const selected = language === "py" ? "python" : language === "ts" ? "typescript" : language;
  const result = collectCoverage(process.cwd(), selected);
  process.stdout.write(`Coverage collected: ${result.tests} tests run, ${result.files} files covered, ${result.ms} ms, ${result.bytes} bytes.\n`);
  return 0;
}
