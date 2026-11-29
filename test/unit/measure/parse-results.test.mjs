import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
