// Part 2: score predictions against ground truth and write miss tables.
import fs from "node:fs";
import path from "node:path";
import { rootFromArgs, resolveTargets } from "./targets.mjs";
import { compareSets, microAverage, median, classifyMiss, symbolMatches } from "./compare.mjs";
import { parseResult } from "./parse-results.mjs";
import { normalizePath, goPackageDir } from "./compare.mjs";

function parseArgs(argv) {
  let out = null;
  const targets = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") out = path.resolve(argv[++i]);
    else if (argv[i] === "--target") targets.push(argv[++i]);
  }
  return { out, targets };
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function failingFiles(row, target, outDir) {
  if (target.runner.kind === "pytest") {
    const rawFile = path.join(outDir, "raw", target.name, `${row.id}.xml`);
    if (fs.existsSync(rawFile)) {
      const scratchRoot = path.join(outDir, "scratch", target.name);
      const parsed = parseResult("pytest", fs.readFileSync(rawFile, "utf8"), scratchRoot);
      const files = [...new Set(parsed.failingTests.map((t) => normalizePath(t.file)))];
      // A test file pytest skipped entirely (a missing plugin: `collection skipped`) never ran, so
      // a suggestion of it can be neither right nor wrong. It is left out of the score.
      row.skippedFiles = (parsed.skippedFiles || []).map((f) => normalizePath(f));
      return target.language === "go" ? files.map((f) => goPackageDir(f, target.module)) : files;
    }
  }
  return row.trulyFailingFiles || [];
}

function medianPerMutant(rows, field) {
  const values = [];
  for (const row of rows) {
    const p = row.predictedFiles.length;
    const f = (row.trueFiles || row.trulyFailingFiles || []).length;
    if (field === "precision") values.push(p ? row.hits / p : 0);
    else if (field === "recall") values.push(f ? row.hits / f : 0);
    else if (field === "predicted") values.push(p);
    else if (field === "failing") values.push((row.trueFiles || row.trulyFailingFiles || []).length);
  }
  return median(values);
}

function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (!args.out) throw new Error("missing --out");
  const root = rootFromArgs(argv);
  const targets = resolveTargets(root, args.targets);
  const columns = [
    "target", "mutants(killed)", "predicted", "truly_failing", "hits", "misses",
    "false_alarms", "precision", "recall", "symbol_found", "median_ms",
  ];
  console.log(columns.map((c) => c.padEnd(20)).join(""));
  const medians = [];

  for (const target of targets) {
    const rows = readLines(path.join(args.out, "results", `${target.name}.predictions.jsonl`));
    // Recompute symbol detection with the qualified-name-aware matcher (older runs stored an exact match).
    const mutantFile = new Map(readLines(path.join(args.out, "results", `${target.name}.jsonl`)).map((m) => [m.id, m.file]));
    for (const row of rows) row.symbolFound = symbolMatches(row.changed, row.symbol, mutantFile.get(row.id));
    const killed = rows.filter((r) => r.status === "killed");
    const survived = rows.filter((r) => r.status === "survived");
    let totalMisses = 0;
    let totalFalseAlarms = 0;
    for (const row of killed) {
      row.trueFiles = failingFiles(row, target, args.out);
      if (row.skippedFiles?.length) {
        const skipped = new Set(row.skippedFiles);
        row.unjudged = row.predictedFiles.filter((f) => skipped.has(f) && !row.trueFiles.includes(f));
        row.predictedFiles = row.predictedFiles.filter((f) => !row.unjudged.includes(f));
      }
      const cmp = compareSets(row.predictedFiles, row.trueFiles);
      row.hits = cmp.hits.length;
      row.misses = cmp.misses;
      row.falseAlarms = cmp.falseAlarms;
      totalMisses += row.misses.length;
      totalFalseAlarms += row.falseAlarms.length;
    }
    fs.writeFileSync(
      path.join(args.out, "results", `${target.name}.scored.jsonl`),
      killed.map((row) => JSON.stringify({
        id: row.id,
        symbol: row.symbol,
        predictedFiles: row.predictedFiles,
        trulyFailingFiles: row.trueFiles,
        hits: row.hits,
        misses: row.misses,
        falseAlarms: row.falseAlarms,
        unjudged: row.unjudged || [],
        symbolFound: row.symbolFound,
        ms: row.ms,
      })).join("\n") + "\n",
      "utf8",
    );
    const aggregate = microAverage(killed.map((row) => ({
      predictedCount: row.predictedFiles.length,
      failingCount: row.trueFiles.length,
      hits: row.hits,
    })));
    const symbolFound = killed.filter((row) => row.symbolFound).length;
    const summary = {
      target: target.name,
      "mutants(killed)": killed.length,
      predicted: aggregate.predicted,
      truly_failing: aggregate.failing,
      hits: aggregate.hits,
      misses: totalMisses,
      false_alarms: totalFalseAlarms,
      precision: aggregate.precision.toFixed(3),
      recall: aggregate.recall.toFixed(3),
      symbol_found: killed.length ? `${symbolFound}/${killed.length}` : "0/0",
      median_ms: Math.round(median(killed.map((row) => row.ms))),
    };
    console.log(columns.map((c) => String(summary[c] ?? "").padEnd(20)).join(""));
    medians.push({
      target: target.name,
      medianPrecision: medianPerMutant(killed, "precision").toFixed(3),
      medianRecall: medianPerMutant(killed, "recall").toFixed(3),
      medianPredictedFiles: medianPerMutant(killed, "predicted"),
      medianTrulyFailingFiles: medianPerMutant(killed, "failing"),
      survivedCount: survived.length,
      survivedPredictedFiles: survived.reduce((sum, row) => sum + row.predictedFiles.length, 0),
    });

    const lines = [
      `# ${target.name} — missed test files`,
      "",
      `Killed mutants: ${killed.length}. Missed files: ${totalMisses}. False alarms: ${totalFalseAlarms}.`,
      "",
      "| Mutant | Symbol | Missed file | Class | Reason |",
      "|---|---|---|---|---|",
    ];
    for (const row of killed) {
      for (const file of row.misses) {
        const verdict = classifyMiss(file, row, target.language);
        lines.push(
          `| ${row.id} | ${row.symbol} | \`${file}\` | ${verdict.class} | ${String(verdict.reason).replace(/\|/g, "\\|")} |`,
        );
      }
    }
    if (totalMisses === 0) lines.push("| — | — | — | — | no missed files |");
    lines.push("");
    const file = path.join(args.out, "results", `${target.name}.misses.md`);
    fs.writeFileSync(file, lines.join("\n"), "utf8");
  }

  console.log("");
  console.log("target" .padEnd(20) + "medPrecision".padEnd(20) + "medRecall".padEnd(20) + "medPredicted".padEnd(20) + "medFailing".padEnd(20) + "survived".padEnd(20) + "survivedPredicted".padEnd(20));
  for (const m of medians) {
    console.log(
      m.target.padEnd(20) +
        m.medianPrecision.padEnd(20) +
        m.medianRecall.padEnd(20) +
        String(m.medianPredictedFiles).padEnd(20) +
        String(m.medianTrulyFailingFiles).padEnd(20) +
        String(m.survivedCount).padEnd(20) +
        String(m.survivedPredictedFiles).padEnd(20),
    );
  }
}

try {
  main();
} catch (error) {
  console.error(String(error && error.stack ? error.stack : error));
  process.exitCode = 1;
}
