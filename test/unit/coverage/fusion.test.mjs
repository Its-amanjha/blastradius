import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";
import { analyze } from "../../../dist/core/analyze.js";
import { hashFile } from "../../../dist/core/discover.js";
import { runCommand } from "../../../dist/core/proc.js";
import { collectCoverage, goProfile, istanbulCoverage } from "../../../dist/coverage/collect.js";
import { buildMap, coveragePath, saveCoverage, selectCoverage } from "../../../dist/coverage/map.js";
import { selectTests } from "../../../dist/runners/index.js";

const fixture = (t, name) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br coverage "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  cpSync(path.resolve("test/fixtures", name), root, { recursive: true });
  mkdirSync(path.join(root, ".blastradius"), { recursive: true });
  return root;
};
const map = (root, source, observations) => saveCoverage(root, buildMap(observations,
  new Map([[source, hashFile(path.join(root, source))]])));
const diff = (file, oldText, start, spans = [1, 1]) => ({
  file, status: "modified", oldText,
  hunks: [{ oldStart: start, newStart: start, oldLines: spans[0], newLines: spans[1] }],
});

test("Python fixture coverage maps baseline lines through edits and drops a different baseline", t => {
  const root = fixture(t, "coverage-py");
  const file = "subject.py";
  const old = readFileSync(path.join(root, file), "utf8");
  map(root, file, [{ source: file, test: "tests/test_checkout.py", id: "tests/test_checkout.py::test_checkout",
    language: "python", spans: [[2, 2]] }]);
  writeFileSync(path.join(root, file), old.replace("9", "10"));
  const warnings = new Set();
  const hits = changes => selectCoverage(root, changes, new Set(["python"]), message => warnings.add(message));
  assert.deepEqual(hits([diff(file, old, 2)]), [
    { file: "tests/test_checkout.py", language: "python", reason: "covers subject.py:2" },
  ]);
  assert.equal(warnings.size, 0);
  // A multi-line replacement of a covered line is still evidence; the reason names its first line.
  assert.deepEqual(hits([diff(file, old, 2, [1, 3])]), [
    { file: "tests/test_checkout.py", language: "python", reason: "covers subject.py:2" },
  ]);
  // A pure addition has no recorded line, so no evidence and no warning.
  assert.deepEqual(hits([diff(file, old, 2, [0, 1])]), []);
  assert.equal(warnings.size, 0);
  assert.deepEqual(hits([diff(file, "different baseline", 2)]), []);
  assert.equal(warnings.size, 1);
  assert.match([...warnings][0], /stale/);
});

test("Go package and V8 statement profiles add the tests behind dynamic dispatch", async t => {
  const go = fixture(t, "coverage-go");
  const ts = fixture(t, "coverage-ts");
  const subjects = [
    { root: go, language: "go", file: "subject.go", line: 9, test: "./client",
      observed: goProfile("mode: set\nexample.com/coverage-go/subject.go:8.25,10.2 1 1\n", "example.com/coverage-go", "client") },
    { root: ts, language: "typescript", file: "subject.ts", line: 2, test: "tests/checkout.test.ts",
      observed: istanbulCoverage(ts, "tests/checkout.test.ts", {
        "subject.ts": { statementMap: { 0: { start: { line: 2 }, end: { line: 2, column: 10 } } }, s: { 0: 1 } },
      }) },
  ];
  for (const { root, language, file, line, test: testFile, observed } of subjects) {
    map(root, file, observed);
    const coverage = selectCoverage(root, [diff(file, undefined, line)], new Set([language]), assert.fail);
    const base = { root, candidates: [], changedFiles: [], languages: [language],
      ctx: { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn: assert.fail } };
    assert.deepEqual((await selectTests(base)).tests, []);
    const [entry] = (await selectTests({ ...base, coverage })).tests;
    assert.equal(entry.file, testFile);
    assert.equal(entry.confidence, "inferred");
    assert.equal(entry.reason, `covers ${file}:${line}`);
    assert.deepEqual(entry.sources, ["coverage"]);
  }
});

test("coverage fuses into changed without executing the selected test, and validates against C8", async t => {
  const root = fixture(t, "coverage-py");
  const git = (...args) => {
    const result = runCommand("git", args, { cwd: root });
    assert.ok(result.ok, result.error ?? result.stderr);
  };
  git("init", "-q");
  writeFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  writeFileSync(path.join(root, "tests/test_checkout.py"), "raise SystemExit('must not run')\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "baseline");
  map(root, "subject.py", [{ source: "subject.py", test: "tests/test_checkout.py", language: "python", spans: [[2, 2]] }]);
  const file = path.join(root, "subject.py");
  writeFileSync(file, readFileSync(file, "utf8").replace("9", "10"));
  const graph = { nodes: [], edges: [], unverified: [] };
  const adapter = {
    id: "python", claims: file => file.endsWith(".py"),
    capabilities: async () => ({ available: true }),
    moduleGraph: async () => graph, changedSymbols: async () => [], resolveUses: async () => graph, testSelector: async () => undefined,
  };
  const report = await analyze({ root, mode: { kind: "changed", ref: "HEAD" }, runnerGateOpen: false }, [adapter]);
  const testEntry = report.tests.find(entry => entry.file === "tests/test_checkout.py");
  assert.equal(testEntry?.reason, "covers subject.py:2", JSON.stringify(report));
  assert.deepEqual(testEntry?.sources, ["coverage"]);
  assert.match(testEntry.command, /pytest/);
  const validate = new Ajv2020().compile(JSON.parse(readFileSync("schema/report.schema.json", "utf8")));
  assert.ok(validate(report), JSON.stringify(validate.errors));

  const result = await selectTests({
    root, changedFiles: [], languages: ["python"], ctx: { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false },
    candidates: [{ file: "tests/test_checkout.py", language: "python", confidence: "name-match", reason: "static evidence" }],
    coverage: [{ file: "tests/test_checkout.py", language: "python", reason: "covers subject.py:2" }],
  });
  assert.equal(result.tests[0].confidence, "name-match");
  assert.deepEqual(result.tests[0].sources, ["coverage", "graph"]);
});

test("collect reports missing runner tools and leaves no map", t => {
  const root = fixture(t, "coverage-ts");
  assert.throws(() => collectCoverage(root, "typescript"), /locally installed Vitest or Jest/);
  assert.equal(existsSync(coveragePath(root)), false);
});

test("a failing Go test still records its coverage", { skip: resolveGo().toolchain ? false : "go toolchain unavailable" }, t => {
  const root = fixture(t, "coverage-go");
  writeFileSync(path.join(root, "client", "fail_test.go"),
    'package client\n\nimport "testing"\n\nfunc TestBroken(t *testing.T) { t.Fatal("broken on purpose") }\n');
  const result = collectCoverage(root, "go");
  assert.equal(result.tests, 1);
  const saved = JSON.parse(readFileSync(coveragePath(root), "utf8"));
  assert.deepEqual(saved.files["subject.go"]?.tests.map(item => item.test), ["client"]);
});
