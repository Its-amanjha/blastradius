import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseVitestJson, parseJUnitXml, parseGoJson, testKey } from "../../../scripts/measure/parse-results.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, "fixtures", name), "utf8");

test("vitest JSON reports only failed assertions", () => {
  const parsed = parseVitestJson(fixture("vitest-sample.json"), "C:/repo/pkgs/core");
  assert.equal(parsed.totalTests, 3);
  assert.deepEqual(parsed.failingTests, [
    { file: "src/addDays/test.ts", name: "addDays adds days" },
  ]);
});

test("pytest JUnit XML reports failed and errored cases", () => {
  const parsed = parseJUnitXml(fixture("pytest-sample.xml"), "C:/repo");
  assert.equal(parsed.totalTests, 2);
  assert.deepEqual(parsed.failingTests, [
    { file: "tests/test_math.py", name: "test_sub" },
  ]);
});

test("go test -json reports named failures and build failures separately", () => {
  const parsed = parseGoJson(fixture("go-sample.jsonl"), "C:/repo");
  assert.deepEqual(parsed.failingTests, [
    { file: "pkg/math", name: "TestSub" },
  ]);
  assert.equal(parsed.buildFailures.length, 1);
  assert.match(parsed.buildFailures[0], /build failed/);
});

test("test keys are stable across runners", () => {
  assert.equal(testKey({ file: "tests/test_math.py", name: "test_sub" }), "tests/test_math.py::test_sub");
});

test("pytest JUnit XML maps a test class back to the module file that holds it", () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "br-junit-"));
  try {
    fs.mkdirSync(path.join(root, "tests"));
    fs.writeFileSync(path.join(root, "tests", "test_debug.py"), "");
    const xml = `<testsuite tests="2"><testcase classname="tests.test_debug.TestDebugRepr" name="test_a"><failure/></testcase>` +
      `<testcase classname="tests.test_other" name="test_b"><failure/></testcase></testsuite>`;
    const parsed = parseJUnitXml(xml, root);
    assert.deepEqual(parsed.failingTests.map((t) => t.file), ["tests/test_debug.py", "tests/test_other.py"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("pytest JUnit XML lists files where every case was skipped", () => {
  const xml = `<testsuite tests="3">` +
    `<testcase classname="" name="tests.test_bench" file="tests/test_bench.py"><skipped message="collection skipped"/></testcase>` +
    `<testcase classname="tests.test_a" name="test_x" file="tests/test_a.py"><skipped/></testcase>` +
    `<testcase classname="tests.test_a" name="test_y" file="tests/test_a.py"/></testsuite>`;
  assert.deepEqual(parseJUnitXml(xml, "C:/repo").skippedFiles, ["tests/test_bench.py"]);
});
