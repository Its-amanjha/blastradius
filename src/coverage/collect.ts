import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { goList } from "../adapters/go/list.js";
import { goEnv, resolveGo } from "../adapters/go/toolchain.js";
import { resolvePython } from "../adapters/python/toolchain.js";
import { hashFile, listProjectFiles } from "../core/discover.js";
import { repoRoot } from "../core/git.js";
import { run } from "../core/proc.js";
import { resolveRunnerBin } from "../runners/plan.js";
import { buildMap, relative, saveCoverage, type CoverageLanguage, type Observed } from "./map.js";

interface Collection {
  tests: number;
  observed: Observed[];
}

const sourceGlobs: Record<CoverageLanguage, RegExp> = {
  python: /\.py$/i, go: /\.go$/i, typescript: /\.[cm]?[jt]sx?$/i,
};
const testGlobs: Record<CoverageLanguage, RegExp> = {
  python: /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i,
  go: /_test\.go$/,
  typescript: /(?:(?:^|\/)test|[._-](?:test|spec))\.[cm]?[jt]sx?$/i,
};

function jsTestFile(root: string, file: string): boolean {
  const text = readFileSync(path.join(root, file), "utf8");
  if (/["'](?:@playwright\/test|cypress)["']/.test(text)) return false;
  return !/(?:^|\/)(?:e2e|playwright|cypress)\//.test(file) || /["'](?:vitest|@jest\/globals)["']/.test(text);
}

function offlineEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, npm_config_offline: "true", CI: "true" };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    const value = key === "NO_PROXY" ? "localhost,127.0.0.1,::1" : "http://127.0.0.1:9";
    Object.assign(env, { [key]: value, [key.toLowerCase()]: value });
  }
  return env;
}

/**
 * Runs one collector. With `output`, a non-zero exit is accepted when the collector
 * still wrote that file: failing tests ran their code, so their coverage is real.
 */
function runCollector(exe: string, args: string[], root: string, env = offlineEnv(), output?: string): string {
  if (output !== undefined) rmSync(output, { recursive: true, force: true });
  const result = run(exe, args, { cwd: root, env, timeoutMs: 600_000 });
  if (!result.ok && !(output !== undefined && result.status !== null && existsSync(output))) {
    const message = result.error || result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    throw new Error(message.length <= 3000 ? message : message.slice(0, 1100) + "\n…\n" + message.slice(-1800));
  }
  return result.stdout;
}

// A context surrounds the whole pytest protocol, including fixture setup and
// teardown. The isolated interpreter imports tools before adding project paths.
const pythonScript = String.raw`
import importlib.util, json, os, sys
sys.path.extend(p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if os.path.isabs(p))
try:
    import coverage
    import pytest
except ImportError as error:
    sys.exit("Python coverage collection requires importable coverage.py and pytest: " + str(error))
root, output = sys.argv[1:3]
sys.path[:0] = [os.path.join(root, "src"), root]
cov = coverage.Coverage(config_file=False, source=[root], data_file=None)
tests = set()
class Contexts:
    @pytest.hookimpl(hookwrapper=True, tryfirst=True)
    def pytest_runtest_protocol(self, item, nextitem):
        tests.add(item.nodeid)
        cov.switch_context(item.nodeid)
        try:
            yield
        finally:
            cov.switch_context("")
cov.start()
try:
    options = ["-q", "-p", "no:cacheprovider"]
    if importlib.util.find_spec("pytest_cov"):
        options.append("--no-cov")
    if importlib.util.find_spec("xdist"):
        options.append("--numprocesses=0")
    status = pytest.main(options, plugins=[Contexts()])
finally:
    cov.stop()
# 1 means some tests failed; their coverage is still real. 2+ means pytest itself failed.
if status not in (0, 1):
    sys.exit(status)
observed = []
for file in sorted(cov.get_data().measured_files()):
    contexts = {}
    for line, names in cov.get_data().contexts_by_lineno(file).items():
        for name in names:
            if name in tests:
                contexts.setdefault(name, []).append([line, line])
    for name, spans in sorted(contexts.items()):
        observed.append([file, name, spans])
with open(output, "w", encoding="utf-8") as target:
    json.dump({"tests": len(tests), "observed": observed}, target)
`;

function collectPython(root: string, scratch: string): Collection {
  const { toolchain } = resolvePython();
  if (!toolchain) throw new Error("Python coverage collection requires Python, coverage.py and pytest.");
  const output = path.join(scratch, "python.json");
  runCollector(toolchain.exe, [...toolchain.prefix, "-I", "-B", "-c", pythonScript, root, output], root, undefined, output);
  const result = JSON.parse(readFileSync(output, "utf8")) as {
    tests: number; observed: Array<[string, string, Observed["spans"]]>;
  };
  return { tests: result.tests, observed: result.observed.flatMap(([file, nodeid, spans]) => {
    const source = relative(root, file);
    const test = relative(root, path.resolve(root, nodeid.split("::", 1)[0]!));
    return source && test ? [{ source, test, id: nodeid, language: "python", spans }] : [];
  }) };
}

export function goProfile(text: string, module: string, test: string): Observed[] {
  const result = new Map<string, Observed>();
  for (const line of text.split(/\r?\n/)) {
    const hit = /^(.*):(\d+)\.\d+,(\d+)\.(\d+)\s+\d+\s+(\d+)$/.exec(line);
    if (!hit || Number(hit[5]) === 0 || !hit[1]!.startsWith(module + "/")) continue;
    const source = hit[1]!.slice(module.length + 1);
    const start = Number(hit[2]);
    const end = Math.max(start, Number(hit[3]) - (Number(hit[4]) === 1 ? 1 : 0));
    const item = result.get(source) ?? { source, test, language: "go", spans: [] };
    item.spans.push([start, end]);
    result.set(source, item);
  }
  return [...result.values()];
}

function collectGo(root: string, scratch: string): Collection {
  const { toolchain } = resolveGo();
  if (!toolchain) throw new Error("Go coverage collection requires Go.");
  const listing = goList(root, toolchain, offlineEnv());
  if (!listing.ok || !listing.module) throw new Error(listing.error ?? "Go coverage requires a module at the repository root.");
  const packages = listing.packages.filter(pkg => (pkg.TestGoFiles?.length ?? 0) + (pkg.XTestGoFiles?.length ?? 0) > 0);
  const output = path.join(scratch, "go.out");
  const observed = packages.flatMap(pkg => {
    const test = path.relative(root, pkg.Dir) === "" ? "." : relative(root, pkg.Dir);
    if (!test) return [];
    runCollector(toolchain.exe, ["test", "-count=1", "-coverpkg=./...", "-coverprofile=" + output,
      test === "." ? "." : "./" + test], root, goEnv(offlineEnv()), output);
    return goProfile(readFileSync(output, "utf8"), listing.module!.path, test);
  });
  return { tests: packages.length, observed };
}

function jsRunner(root: string, file: string) {
  for (let cwd = path.dirname(file); ; cwd = path.dirname(cwd)) {
    if (existsSync(path.join(cwd, "package.json")) || cwd === root) {
      for (const kind of ["vitest", "jest"] as const) {
        const bin = resolveRunnerBin(cwd, kind, root);
        if (bin) return { cwd, bin, kind };
      }
    }
    if (cwd === root || path.dirname(cwd) === cwd) break;
  }
  throw new Error("JavaScript coverage collection requires a locally installed Vitest or Jest.");
}

export function istanbulCoverage(root: string, test: string, doc: Record<string, {
  statementMap: Record<string, { start: { line: number }; end: { line: number; column: number } }>;
  s: Record<string, number>;
}>): Observed[] {
  return Object.entries(doc).flatMap(([file, item]) => {
    const source = relative(root, path.resolve(root, file));
    if (!source) return [];
    const spans = Object.entries(item.statementMap).flatMap(([id, statement]): Observed["spans"] =>
      item.s[id] ? [[statement.start.line, Math.max(statement.start.line,
        statement.end.line - (statement.end.column === 0 ? 1 : 0))]] : []);
    return [{ source, test, language: "typescript", spans }];
  });
}

function collectJs(root: string, scratch: string, files: string[]): Collection {
  const observed: Observed[] = [];
  for (const [index, test] of files.entries()) {
    const file = path.join(root, test);
    const { cwd, bin, kind } = jsRunner(root, file);
    const report = path.join(scratch, String(index));
    if (kind === "vitest") {
      try { createRequire(bin).resolve("@vitest/coverage-v8"); }
      catch { throw new Error("Vitest coverage requires a locally installed @vitest/coverage-v8."); }
    }
    const testPath = "./" + path.relative(cwd, file).split(path.sep).join("/");
    const args = kind === "vitest"
      ? ["run", "--coverage", "--coverage.provider=v8", "--coverage.reporter=json", "--coverage.reportsDirectory=" + report, testPath]
      : ["--runInBand", "--coverage", "--coverageProvider=v8", "--coverageReporters=json",
        "--coverageDirectory=" + report, "--runTestsByPath", testPath];
    const final = path.join(report, "coverage-final.json");
    runCollector(process.execPath, [bin, ...args], cwd, undefined, final);
    observed.push(...istanbulCoverage(root, test, JSON.parse(readFileSync(final, "utf8"))));
  }
  return { tests: files.length, observed };
}

/** This is the only analysis entry point that runs coverage collectors. */
export function collectCoverage(directory: string, language?: CoverageLanguage): {
  tests: number; files: number; bytes: number; ms: number;
} {
  const start = performance.now();
  const requested = realpathSync(directory);
  const root = realpathSync(repoRoot(requested) ?? requested);
  const cache = path.join(root, ".blastradius");
  const paths = listProjectFiles(root).paths.filter(file => !file.startsWith(".blastradius/"));
  const languages = language ? [language] : Object.keys(testGlobs) as CoverageLanguage[];
  const plans = languages.map(id => ({ id, files: paths.filter(file => testGlobs[id].test(file) &&
    (id !== "typescript" || jsTestFile(root, file))) }))
    .filter(item => item.files.length);
  if (!plans.length) throw new Error("No matching test files found for coverage collection.");
  const hashes = new Map<string, string>();
  for (const file of paths) {
    if (!plans.some(({ id }) => sourceGlobs[id].test(file))) continue;
    const hash = hashFile(path.join(root, file));
    if (hash) hashes.set(file, hash);
  }
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(path.join(cache, "coverage-"));
  try {
    const results = plans.map(({ id, files }) => id === "python" ? collectPython(root, scratch) :
      id === "go" ? collectGo(root, scratch) : collectJs(root, scratch, files));
    for (const file of new Set(results.flatMap(result => result.observed.map(item => item.source)))) {
      if (hashes.has(file) && hashFile(path.join(root, file)) !== hashes.get(file)) hashes.delete(file);
    }
    const map = buildMap(results.flatMap(result => result.observed), hashes);
    return { tests: results.reduce((sum, result) => sum + result.tests, 0),
      files: Object.keys(map.files).length, bytes: saveCoverage(root, map), ms: Math.round(performance.now() - start) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
