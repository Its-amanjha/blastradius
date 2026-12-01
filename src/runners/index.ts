import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { AdapterContext } from "../core/adapter.js";
import type { CoverageHit } from "../coverage/map.js";
import type { Confidence, TestCandidate, TestEntry, TestsTotalSource } from "../core/model.js";
import { goEnv, resolveGo } from "../adapters/go/toolchain.js";
import { run } from "../core/proc.js";
import { Detector, type JsContext } from "./detect.js";
import {
  argvFor,
  displayFor,
  groupKey,
  resolveRunnerBin,
  unittestModule,
} from "./plan.js";
import {
  conventionPaths,
  countGoTestPackages,
  countTestFiles,
  familyOf,
  isGoTestFile,
  keyOf,
  languageOf,
} from "./paths.js";
import { jestRelated, vitestRelated } from "./runner-source.js";
import type { Check, PendingTest, Placement, TestSource } from "./types.js";
import { validateTests } from "./validate.js";

export interface SelectInput {
  root: string;
  /** Test files reached through the graph (from rankAffected). */
  candidates: TestCandidate[];
  coverage?: CoverageHit[];
  /** Changed source files, for path conventions. */
  changedFiles: string[];
  /** Adapter ids present in this run. */
  languages: string[];
  /** ctx.runnerGateOpen gates list/collect/related selectors. */
  ctx: AdapterContext;
}

export interface SelectResult {
  tests: TestEntry[];
  testsTotal: number;
  testsTotalSource: TestsTotalSource;
  warnings: string[];
}

const CONFIDENCE_RANK: Record<Confidence, number> = {
  resolved: 3,
  inferred: 2,
  "name-match": 1,
  unknown: 0,
};

type Family = "js" | "python" | "go";

function familyOfLanguage(language: string): Family {
  if (language === "python") return "python";
  if (language === "go") return "go";
  return "js";
}

function isPythonRunner(runner: Placement["runner"]): boolean {
  return runner === "pytest" || runner === "unittest";
}

function commandFor(p: PendingTest, root: string): string {
  const files = isPythonRunner(p.placement.runner) && p.placement.runner === "unittest"
    ? [unittestModule(p.placement.arg)]
    : [p.placement.arg];
  const cwdRel = path.relative(root, p.placement.cwd).split(path.sep).join("/");
  return displayFor(p.placement.runner, p.placement.pm, files, p.placement.extra ?? [], cwdRel);
}

/** Tests to run, merged from graph, path conventions and (when gated open) the runner itself. */
export async function selectTests(input: SelectInput): Promise<SelectResult> {
  const root = path.resolve(input.root);
  const gateOpen = input.ctx.runnerGateOpen;
  const cacheDir = input.ctx.cacheDir;
  const warnings: string[] = [];
  const merged = new Map<string, PendingTest>();
  const detector = new Detector(root, gateOpen, (message) => warnings.push(message));

  const add = async (
    absFile: string,
    language: string,
    confidence: Confidence,
    reason: string,
    source: TestSource,
  ): Promise<void> => {
    const placement = await detector.place(absFile, language);
    if (!placement) return;
    const key = keyOf(placement.file);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        key,
        file: placement.file,
        language,
        confidence,
        reason,
        sources: new Set([source]),
        abs: absFile,
        placement: source === "coverage" && language === "python" ? { ...placement, runner: "pytest" } : placement,
      });
      return;
    }
    existing.sources.add(source);
    if (source !== "coverage" && CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[existing.confidence]) {
      existing.confidence = confidence;
      existing.reason = reason;
    }
  };

  // 1. graph source: the merge policy never drops these.
  for (const candidate of input.candidates) {
    const abs = path.resolve(root, candidate.file);
    await add(abs, candidate.language, candidate.confidence, candidate.reason, "graph");
  }

  // 2. convention source: cart.ts <-> cart.test.ts / test_cart.py / same Go package.
  for (const changed of input.changedFiles) {
    const abs = path.resolve(root, changed);
    if (!existsSync(abs)) continue;
    const family = familyOf(changed);
    if (family === "js" || family === "python") {
      for (const candidate of conventionPaths(changed)) {
        const candidateAbs = path.resolve(root, candidate);
        if (!existsSync(candidateAbs)) continue;
        await add(candidateAbs, languageOf(candidate), "inferred", `follows the path convention for ${path.posix.basename(changed)}`, "convention");
      }
    } else if (family === "go") {
      const placement = await detector.place(abs, "go");
      if (!placement) continue;
      const dir = path.resolve(root, placement.arg);
      try {
        for (const name of readdirSync(dir)) {
          if (!isGoTestFile(name)) continue;
          await add(path.join(dir, name), "go", "inferred", `tests the ${placement.file} package`, "convention");
        }
      } catch {
        // unreadable package dir: nothing to add
      }
    }
  }

  // 3. runner source: gated. A test only the runner picked stays, at `inferred`.
  if (gateOpen) {
    const byPackage = new Map<string, { ctx: JsContext; changed: string[] }>();
    for (const changed of input.changedFiles) {
      const abs = path.resolve(root, changed);
      if (familyOf(changed) !== "js" || !existsSync(abs)) continue;
      const js = detector.jsContext(abs);
      if (!js) continue;
      const group = byPackage.get(js.cwd) ?? { ctx: js, changed: [] };
      group.changed.push(abs);
      byPackage.set(js.cwd, group);
    }
    for (const { ctx: js, changed } of byPackage.values()) {
      if (js.runner !== "jest" && js.runner !== "vitest") continue;
      const bin = resolveRunnerBin(js.cwd, js.runner, root);
      if (!bin) {
        warnings.push(`${js.runner} is not installed under ${js.cwd}; runner-assisted selection skipped`);
        continue;
      }
      const selected = js.runner === "jest"
        ? jestRelated(bin, js.cwd, changed)
        : vitestRelated(
            bin,
            js.cwd,
            changed.map((abs) => path.relative(js.cwd, abs).split(path.sep).join("/")),
            path.join(cacheDir, `vitest-related-${process.pid}.json`),
          );
      for (const abs of selected) {
        if (!existsSync(abs)) continue;
        await add(abs, languageOf(abs), "inferred", `selected by ${js.runner}`, "runner");
      }
    }
  }

  for (const hit of input.coverage ?? []) {
    const file = path.resolve(root, hit.file);
    if (existsSync(file)) await add(file, hit.language, "inferred", hit.reason, "coverage");
  }
  const pending = [...merged.values()];
  const checks = await validateTests(pending, {
    root,
    gateOpen,
    cacheDir,
    warn: (message) => warnings.push(message),
  });

  const tests: TestEntry[] = pending
    .sort((a, b) => (a.file === b.file ? 0 : a.file < b.file ? -1 : 1))
    .map((p) => {
      const check: Check = checks.get(p.key) ?? { validated: "none" };
      const entry: TestEntry = {
        file: p.file,
        reason: p.reason,
        confidence: p.confidence,
        language: p.language,
        command: commandFor(p, root),
        validated: check.validated,
        sources: [...p.sources].sort() as TestEntry["sources"],
      };
      if (check.validated === "none" && check.reason) entry.validatedReason = check.reason;
      const notes = [...(p.placement.notes ?? [])];
      if (p.placement.runner === "playwright" || p.placement.runner === "cypress") notes.unshift("requires a running app");
      if (notes.length > 0) entry.note = notes.join("; ");
      return entry;
    });

  const totals = computeTotals(pending, checks, input.languages, gateOpen, root);
  return { tests, testsTotal: totals.total, testsTotalSource: totals.source, warnings };
}

function computeTotals(
  pending: PendingTest[],
  checks: Map<string, Check>,
  languages: string[],
  gateOpen: boolean,
  root: string,
): { total: number; source: TestsTotalSource } {
  const families = new Set<Family>();
  for (const language of languages) families.add(familyOfLanguage(language));
  for (const p of pending) families.add(familyOfLanguage(p.language));

  let total = 0;
  let usedGlob = false;
  let usedCollected = false;
  let usedList = false;

  for (const family of families) {
    const members = pending.filter((p) => familyOfLanguage(p.language) === family);
    const groups = new Map<string, Check>();
    if (gateOpen && members.length > 0) {
      for (const p of members) {
        const check = checks.get(p.key);
        if (check?.total !== undefined && check.totalSource) {
          // One contribution per runner invocation (Go: per package).
          const key = family === "go" ? `${groupKey(p.placement)}\u0000${p.placement.arg}` : groupKey(p.placement);
          groups.set(key, check);
        }
      }
    }
    const covered = members.length > 0 && members.every((p) => {
      const check = checks.get(p.key);
      return check?.total !== undefined && check.totalSource !== undefined;
    });
    if (covered) {
      let sum = 0;
      for (const check of groups.values()) {
        sum += check.total ?? 0;
        if (check.totalSource === "collected") usedCollected = true;
        if (check.totalSource === "list") usedList = true;
      }
      total += sum;
    } else {
      total += family === "go" ? countGoTestPackages(root) : countTestFiles(root, family);
      usedGlob = true;
    }
  }

  const source: TestsTotalSource = usedGlob ? "glob" : usedCollected ? "collected" : usedList ? "list" : "glob";
  // A runner-assisted or coverage-fused selection can add a test file whose name the glob does
  // not recognise. Those files are known to be tests, so they can never sit above the total.
  return { total: usedGlob ? Math.max(total, pending.length) : total, source };
}

function resolvePackageEntry(root: string, entry: TestEntry): string {
  const rel = entry.file.startsWith("./") ? entry.file.slice(2) : entry.file;
  return path.resolve(root, rel);
}

/** Runs the emitted plans, once per runner and working directory. Returns the first non-zero exit. */
export async function runTests(tests: TestEntry[], opts: { root: string; dryRun: boolean }): Promise<number> {
  const root = path.resolve(opts.root);

  if (opts.dryRun) {
    for (const entry of tests) process.stdout.write(`${entry.command}\n`);
    return 0;
  }

  const detector = new Detector(root, true, () => {});
  // Every spawned command uses the same runner, folder and extra flags as its displayed form.
  const groups = new Map<string, { placement: Placement; args: string[] }>();
  let exit = 0;

  for (const entry of tests) {
    const abs = resolvePackageEntry(root, entry);
    const placement = await detector.place(abs, entry.language);
    if (!placement) {
      process.stderr.write(`blastradius: no test runner for ${entry.file}\n`);
      exit = exit || 1;
      continue;
    }
    const key = groupKey(placement);
    const group = groups.get(key) ?? { placement, args: [] };
    group.args.push(placement.runner === "unittest" ? unittestModule(placement.arg) : placement.arg);
    groups.set(key, group);
  }

  for (const { placement, args } of groups.values()) {
    let exe: string;
    let argv: string[];
    let env: NodeJS.ProcessEnv | undefined;

    if (placement.runner === "go-test") {
      const { toolchain } = resolveGo();
      if (!toolchain) {
        process.stderr.write("blastradius: go is unavailable, cannot run go test\n");
        exit = exit || 1;
        continue;
      }
      exe = toolchain.exe;
      argv = argvFor(placement.runner, args);
      env = goEnv();
    } else if (isPythonRunner(placement.runner)) {
      const { toolchain } = await detector.pythonToolchain();
      if (!toolchain) {
        process.stderr.write("blastradius: no usable python interpreter, cannot run the tests\n");
        exit = exit || 1;
        continue;
      }
      exe = toolchain.exe;
      argv = [...toolchain.prefix, ...argvFor(placement.runner, args)];
    } else if (placement.runner === "node-test") {
      exe = process.execPath;
      argv = argvFor(placement.runner, args);
    } else {
      const bin = resolveRunnerBin(placement.cwd, placement.runner, root);
      if (!bin) {
        process.stderr.write(`blastradius: ${placement.runner} is not installed under ${placement.cwd}\n`);
        exit = exit || 1;
        continue;
      }
      exe = process.execPath;
      argv = [bin, ...argvFor(placement.runner, args, placement.extra ?? [])];
    }

    const r = run(exe, argv, { cwd: placement.cwd, env, timeoutMs: 600_000 });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (!r.ok) exit = exit || r.status || 1;
  }

  return exit;
}

export type { SelectResult as SelectTestsResult };
