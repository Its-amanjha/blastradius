import { collectCoverage } from "../coverage/collect.js";

export function runCoverage(language?: string): number {
  if (language !== undefined && language !== "py" && language !== "ts" && language !== "go") {
    throw new Error("Coverage --lang must be ts, py or go.");
  }
  const selected = language === "py" ? "python" : language === "ts" ? "typescript" : language;
  const result = collectCoverage(process.cwd(), selected);
  process.stdout.write(`Coverage collected: ${result.tests} tests run, ${result.files} files covered, ${result.ms} ms, ${result.bytes} bytes.\n`);
  return 0;
}
