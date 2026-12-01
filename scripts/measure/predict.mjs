// Part 2: run this repo's CLI on every part-1 mutant and record its prediction.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rootFromArgs, resolveTargets } from "./targets.mjs";
import { prepareScratch, scratchStatus } from "./runner.mjs";
import { applyCandidate } from "./mutate.mjs";
import { exec } from "./proc.mjs";
import { parseResult } from "./parse-results.mjs";
import { normalizePath, goPackageDir, symbolMatches } from "./compare.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

function parseArgs(argv) {
  const args = { targets: [], out: null, repo: REPO, skipExisting: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--target") args.targets.push(argv[++i]);
    else if (a === "--out") args.out = path.resolve(argv[++i]);
    else if (a === "--repo") args.repo = path.resolve(argv[++i]);
    else if (a === "--skip-existing") args.skipExisting = true;
    else if (a === "--coverage") args.coverage = true;
    else if (a !== "--root" && argv[i - 1] !== "--root") throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function childEnv(target) {
  const env = { ...process.env };
  if (target.language === "go") {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(target.env)) env[key] = value;
  return env;
}

function failingFiles(mutant, target, rawFile, root) {
  let files = (mutant.failingTests || []).map((t) => t.file);
  if (target.runner.kind === "pytest" && fs.existsSync(rawFile)) {
    const parsed = parseResult(target.runner.kind, fs.readFileSync(rawFile, "utf8"), root);
    files = parsed.failingTests.map((t) => t.file);
  }
  const unique = [...new Set(files.map((f) => normalizePath(f)))];
  return target.language === "go" ? unique.map((f) => goPackageDir(f, target.module)) : unique;
}

function runOneTarget(target, args, root) {
  const outDir = args.out;
  const resultsDir = path.join(outDir, "results");
  const jsonl = path.join(resultsDir, `${target.name}.jsonl`);
  const generatedFile = path.join(resultsDir, `${target.name}.generated.json`);
  const mutants = fs.readFileSync(jsonl, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const generated = JSON.parse(fs.readFileSync(generatedFile, "utf8")).candidates;
  const predictionsFile = path.join(resultsDir, `${target.name}.predictions.jsonl`);
  const done = new Set();
  if (args.skipExisting && fs.existsSync(predictionsFile)) {
    for (const line of fs.readFileSync(predictionsFile, "utf8").split(/\r?\n/).filter(Boolean)) {
      done.add(JSON.parse(line).id);
    }
  } else {
    fs.writeFileSync(predictionsFile, "", "utf8");
  }

  const scratch = prepareScratch(target, path.join(outDir, "scratch"));
  const excludeFile = path.join(scratch, ".git", "info", "exclude");
  fs.appendFileSync(excludeFile, "\n.blastradius/\n");
  const cli = path.join(args.repo, "dist", "cli.js");
  const cwd = path.join(scratch, target.runner.cwd);
  const env = childEnv(target);
  if (args.coverage) {
    const dir = path.join(scratch, ".blastradius");
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(outDir, "coverage", target.name + ".json"), path.join(dir, "coverage-map.json"));
    delete env.BLASTRADIUS_DISABLE_COVERAGE;
  } else {
    env.BLASTRADIUS_DISABLE_COVERAGE = "1";
  }

  let processed = 0;
  for (const mutant of mutants) {
    if (done.has(mutant.id)) continue;
    const index = Number(mutant.id.split("-").pop()) - 1;
    const candidate = generated[index];
    if (!candidate || candidate.file !== mutant.file || candidate.line !== mutant.line) {
      throw new Error(`${mutant.id}: generated candidate does not match JSONL record`);
    }
    const file = path.join(scratch, candidate.file);
    const original = fs.readFileSync(file, "utf8");
    let record;
    try {
      fs.writeFileSync(file, applyCandidate(original, candidate), "utf8");
      const raw = exec(process.execPath, [cli, "changed", "--json"], { cwd, env, timeoutMs: 600_000 });
      let report = null;
      let parseError = null;
      try {
        report = JSON.parse(raw.stdout);
      } catch (error) {
        parseError = String(error.message || error);
      }
      const changed = report ? report.changed || [] : [];
      const symbolFound = symbolMatches(changed, mutant.symbol, mutant.file);
      const predicted = [...new Set((report ? report.tests || [] : []).map((t) => normalizePath(t.file)))];
      const rawFile = path.join(outDir, "raw", target.name, `${mutant.id}.xml`);
      record = {
        id: mutant.id,
        target: target.name,
        status: mutant.status,
        symbol: mutant.symbol,
        changed: changed.map((item) => ({ id: item.id, file: item.file, symbol: item.symbol })),
        symbolFound,
        affectedCount: report ? report.affected.length : 0,
        predictedFiles: predicted,
        predictedCount: predicted.length,
        unverified: report ? report.unverified || [] : [],
        warnings: report ? report.warnings || [] : [],
        ms: report ? report.stats.ms : -1,
        cliStatus: raw.status,
        cliError: parseError || raw.error || null,
        trulyFailingFiles:
          mutant.status === "killed" ? failingFiles(mutant, target, rawFile, path.join(outDir, "scratch", target.name)) : [],
      };
    } finally {
      fs.writeFileSync(file, original, "utf8");
      const statusLines = scratchStatus(scratch);
      if (statusLines.length) {
        throw new Error(`${target.name}: scratch not clean after ${mutant.id}: ${statusLines.join(" | ")}`);
      }
    }
    fs.appendFileSync(predictionsFile, JSON.stringify(record) + "\n", "utf8");
    processed += 1;
    console.log(
      `[${target.name}] ${mutant.id} ${record.status} predicted=${record.predictedCount} ` +
        `trulyFailing=${record.trulyFailingFiles.length} symbolFound=${record.symbolFound} ms=${record.ms}`,
    );
  }
  console.log(`[${target.name}] predictions done: ${processed} new, ${done.size} reused`);
}

function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (!args.out) throw new Error("missing --out");
  const root = rootFromArgs(argv);
  const targets = resolveTargets(root, args.targets);
  for (const target of targets) runOneTarget(target, args, root);
}

try {
  main();
} catch (error) {
  console.error(String(error && error.stack ? error.stack : error));
  process.exitCode = 1;
}
