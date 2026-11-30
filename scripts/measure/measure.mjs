// Generate mutants, run full suites, and write one JSONL file per target.
import fs from "node:fs";
import path from "node:path";
import { rootFromArgs, resolveTargets } from "./targets.mjs";
import { listFiles } from "./glob.mjs";
import { generateCandidates, applyCandidate, candidateDiff } from "./mutate.mjs";
import { prepareScratch, runSuite, scratchStatus, verifyCommit, originalStatuses } from "./runner.mjs";
import { testKey } from "./parse-results.mjs";

function parseArgs(argv) {
  const args = { targets: [], limit: 30, seed: 1, timeout: 900_000, out: null, generateOnly: false, skipBaseline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--target") args.targets.push(argv[++i]);
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--seed") args.seed = Number(argv[++i]);
    else if (a === "--timeout") args.timeout = Number(argv[++i]);
    else if (a === "--out") args.out = path.resolve(argv[++i]);
    else if (a === "--generate-only") args.generateOnly = true;
    else if (a === "--skip-baseline") args.skipBaseline = true;
    else if (a !== "--root" && a !== undefined && argv[i - 1] !== "--root") {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function classify(raw, parsed, flaky) {
  const failingAll = parsed.failingTests || [];
  const failing = failingAll.filter((t) => !flaky.has(testKey(t)));
  const timedOut = /timed out/i.test(raw.error || "");
  const broken = Boolean(parsed.buildFailures && parsed.buildFailures.length) || (!raw.ok && parsed.totalTests === 0);
  let status = "survived";
  if (timedOut) status = "timeout";
  else if (failing.length) status = "killed";
  else if (broken || !raw.ok) status = "invalid";
  return { status, failing };
}

function runTarget(target, args, root) {
  verifyCommit(target.clonePath, target.commit);
  const outDir = args.out || path.join(root, "measure-out");
  const resultsDir = path.join(outDir, "results");
  const rawDir = path.join(outDir, "raw", target.name);
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(rawDir, { recursive: true });

  const files = listFiles(target.clonePath, target.sourceGlobs, target.excludeGlobs);
  const candidates = generateCandidates({
    root: target.clonePath,
    files,
    language: target.language,
    seed: args.seed,
    operators: target.operators,
  });
  writeJson(path.join(resultsDir, `${target.name}.generated.json`), {
    target: target.name,
    commit: target.commit,
    seed: args.seed,
    files: files.length,
    candidates,
  });
  if (args.generateOnly) return { generated: candidates.length };

  const scratch = prepareScratch(target, path.join(outDir, "scratch"));
  const baseline = [];
  const flakyFile = path.join(resultsDir, `${target.name}.flaky.json`);
  if (args.skipBaseline && fs.existsSync(flakyFile)) {
    const reused = JSON.parse(fs.readFileSync(flakyFile, "utf8"));
    for (const key of reused) {
      const [file, name] = key.split("::");
      baseline.push({ raw: { ok: true, status: 0 }, parsed: { totalTests: 0, failingTests: [{ file, name }] } });
    }
    console.log(`[${target.name}] reusing ${reused.length} baseline failures from ${flakyFile}`);
  } else {
    for (let i = 1; i <= 2; i += 1) {
      const outFile = path.join(rawDir, `baseline-${i}.xml`);
      const { raw, parsed } = runSuite(target, scratch, outFile, args.timeout);
      if (!raw.ok && parsed.totalTests === 0) {
        throw new Error(`${target.name} baseline ${i} failed to run: ${raw.error || raw.stderr.slice(0, 400)}`);
      }
      baseline.push({ raw, parsed });
      console.log(
        `[${target.name}] baseline ${i}: total=${parsed.totalTests} failing=${parsed.failingTests.length} ` +
          `status=${raw.status} wallMs=${raw.durationMs}`,
      );
    }
  }
  const flakyTests = [...new Set(baseline.flatMap((b) => b.parsed.failingTests.map(testKey)))].sort();
  writeJson(path.join(resultsDir, `${target.name}.flaky.json`), flakyTests);
  const flaky = new Set(flakyTests);

  const jsonl = path.join(resultsDir, `${target.name}.jsonl`);
  fs.writeFileSync(jsonl, "", "utf8");
  let valid = 0;
  let invalid = 0;
  let killed = 0;
  let survived = 0;
  let timeout = 0;
  let used = 0;
  for (const candidate of candidates) {
    if (valid >= args.limit) break;
    used += 1;
    const id = `${target.name}-${String(used).padStart(4, "0")}`;
    const filePath = path.join(scratch, candidate.file);
    const original = fs.readFileSync(filePath, "utf8");
    let raw;
    let parsed;
    let record;
    const started = Date.now();
    try {
      const mutated = applyCandidate(original, candidate);
      fs.writeFileSync(filePath, mutated, "utf8");
      const outFile = path.join(rawDir, `${id}.xml`);
      const result = runSuite(target, scratch, outFile, args.timeout);
      raw = result.raw;
      parsed = result.parsed;
      const { status, failing } = classify(raw, parsed, flaky);
      record = {
        id,
        target: target.name,
        commit: target.commit,
        file: candidate.file,
        line: candidate.line,
        operator: candidate.operator,
        symbol: candidate.symbol,
        diff: candidateDiff(candidate, original),
        status,
        failingTests: failing,
        durationMs: raw.durationMs,
      };
      if (status === "killed") killed += 1;
      else if (status === "survived") survived += 1;
      else if (status === "invalid") invalid += 1;
      else timeout += 1;
      if (status === "killed" || status === "survived") valid += 1;
    } catch (error) {
      record = {
        id,
        target: target.name,
        commit: target.commit,
        file: candidate.file,
        line: candidate.line,
        operator: candidate.operator,
        symbol: candidate.symbol,
        diff: candidateDiff(candidate, original),
        status: "invalid",
        failingTests: [],
        durationMs: Date.now() - started,
      };
      invalid += 1;
    } finally {
      fs.writeFileSync(filePath, original, "utf8");
      const statusLines = scratchStatus(scratch);
      if (statusLines.length) {
        throw new Error(`${target.name}: scratch not clean after ${id}: ${statusLines.join(" | ")}`);
      }
    }
    fs.appendFileSync(jsonl, JSON.stringify(record) + "\n", "utf8");
    console.log(
      `[${target.name}] ${id} ${record.status} ${record.operator} ${record.file}:${record.line} ` +
        `failed=${record.failingTests.length} wallMs=${record.durationMs}`,
    );
  }
  writeJson(path.join(resultsDir, `${target.name}.summary.json`), {
    target: target.name,
    commit: target.commit,
    seed: args.seed,
    candidatesAvailable: candidates.length,
    candidatesUsed: used,
    valid,
    killed,
    survived,
    invalid,
    timeout,
    flakyExcluded: flakyTests.length,
    baselineTotal: baseline[0] ? baseline[0].parsed.totalTests : 0,
  });
  return { candidates: candidates.length, valid, killed, survived, invalid, timeout, flaky: flakyTests.length };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = rootFromArgs(process.argv.slice(2));
  const targets = resolveTargets(root, args.targets);
  const originals = originalStatuses(targets);
  for (const item of originals) {
    if (item.status) throw new Error(`original clone is not clean: ${item.clone}\n${item.status}`);
  }
  for (const target of targets) {
    const result = runTarget(target, args, root);
    console.log(`[${target.name}] done ${JSON.stringify(result)}`);
  }
  const finalOriginals = originalStatuses(targets);
  for (const item of finalOriginals) {
    console.log(`ORIGINAL ${item.name} git status --porcelain: ${item.status ? `\n${item.status}` : "(empty)"}`);
    if (item.status) throw new Error(`original clone changed: ${item.clone}`);
  }
}

try {
  main();
} catch (error) {
  console.error(String(error && error.stack ? error.stack : error));
  process.exitCode = 1;
}
