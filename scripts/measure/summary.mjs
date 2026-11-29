// Print a per-target summary from the JSONL files produced by measure.mjs.
import fs from "node:fs";
import path from "node:path";
import { rootFromArgs, resolveTargets } from "./targets.mjs";

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function parseArgs(argv) {
  let out = null;
  const names = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") out = path.resolve(argv[++i]);
    else if (argv[i] === "--target") names.push(argv[++i]);
  }
  return { out, names };
}

function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const root = rootFromArgs(argv);
  const outDir = args.out || path.join(root, "measure-out");
  const targets = resolveTargets(root, args.names);
  const rows = [];
  let totalWall = 0;
  for (const target of targets) {
    const resultsDir = path.join(outDir, "results", `${target.name}.jsonl`);
    if (!fs.existsSync(resultsDir)) {
      rows.push({ target: target.name, error: "missing JSONL" });
      continue;
    }
    const lines = fs.readFileSync(resultsDir, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const counts = { generated: lines.length, killed: 0, survived: 0, invalid: 0, timeout: 0 };
    const failingCounts = [];
    let wall = 0;
    for (const line of lines) {
      counts[line.status] = (counts[line.status] || 0) + 1;
      wall += line.durationMs || 0;
      if (line.status === "killed") failingCounts.push(line.failingTests.length);
    }
    totalWall += wall;
    let flaky = [];
    try {
      flaky = JSON.parse(fs.readFileSync(path.join(outDir, "results", `${target.name}.flaky.json`), "utf8"));
    } catch {
      // optional
    }
    rows.push({
      target: target.name,
      ...counts,
      flakyExcluded: flaky.length,
      medianFailingTestsPerKilled: median(failingCounts),
      wallSeconds: (wall / 1000).toFixed(1),
    });
  }
  const columns = [
    "target", "generated", "killed", "survived", "invalid", "timeout",
    "flakyExcluded", "medianFailingTestsPerKilled", "wallSeconds",
  ];
  console.log(columns.map((c) => c.padEnd(28)).join(""));
  for (const row of rows) {
    console.log(columns.map((c) => String(row[c] ?? "").padEnd(28)).join(""));
  }
  console.log(`TOTAL_WALL_SECONDS=${(totalWall / 1000).toFixed(1)}`);
}

try {
  main();
} catch (error) {
  console.error(String(error && error.stack ? error.stack : error));
  process.exitCode = 1;
}
