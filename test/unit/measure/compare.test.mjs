import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizePath,
  goPackageDir,
  compareSets,
  microAverage,
  median,
  classifyMiss,
} from "../../../scripts/measure/compare.mjs";

test("path normalization is posix and drops leading ./", () => {
  assert.equal(normalizePath("tests\\test_math.py"), "tests/test_math.py");
  assert.equal(normalizePath("./pkgs/core/src/a.ts"), "pkgs/core/src/a.ts");
  assert.equal(normalizePath("middleware/"), "middleware");
});

test("Go package mapping converts import paths to module-relative dirs", () => {
  const module = "github.com/labstack/echo/v5";
  assert.equal(goPackageDir("github.com/labstack/echo/v5", module), ".");
  assert.equal(goPackageDir("github.com/labstack/echo/v5/middleware", module), "middleware");
  assert.equal(goPackageDir("./middleware", module), "middleware");
  assert.equal(goPackageDir("other/pkg", module), "other/pkg");
});

test("set comparison yields hits, misses and false alarms", () => {
  const result = compareSets(["./a/test.ts", "b/test.ts"], ["a/test.ts", "c/test.ts"]);
  assert.deepEqual(result.hits, ["a/test.ts"]);
  assert.deepEqual(result.misses, ["c/test.ts"]);
  assert.deepEqual(result.falseAlarms, ["b/test.ts"]);
});

test("micro averaging sums counts before dividing", () => {
  const result = microAverage([
    { predictedCount: 2, failingCount: 2, hits: 1 },
    { predictedCount: 1, failingCount: 3, hits: 1 },
  ]);
  assert.equal(result.predicted, 3);
  assert.equal(result.failing, 5);
  assert.equal(result.hits, 2);
  assert.equal(result.precision, 2 / 3);
  assert.equal(result.recall, 2 / 5);
});

test("median handles even and odd lists", () => {
  assert.equal(median([1, 3, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), 0);
});

test("miss classification uses unverified reasons first", () => {
  const prediction = {
    symbolFound: true,
    affected: [],
    unverified: [{ file: "tests/test_a.py", reason: "fixture cart_service (conftest)" }],
  };
  assert.deepEqual(classifyMiss("tests/test_a.py", prediction, "python"), {
    class: "fixture",
    reason: "fixture cart_service (conftest)",
  });
  assert.equal(classifyMiss("tests/test_a.py", { ...prediction, unverified: [] }, "python").class, "fixture");
  assert.equal(classifyMiss("src/a.ts", { symbolFound: false, affected: [], unverified: [] }, "typescript").class, "symbol-not-found");
  assert.equal(classifyMiss("src/a.ts", { symbolFound: true, affected: [], unverified: [] }, "typescript").class, "other");
});

test("symbol detection matches qualified names, in the same file", async () => {
  const { symbolMatches } = await import("../../../scripts/measure/compare.mjs");
  const changed = [{ id: "src/rules.py#Rule.__repr__", file: "src/rules.py", symbol: "Rule.__repr__" }];
  assert.equal(symbolMatches(changed, "__repr__", "src/rules.py"), true);
  assert.equal(symbolMatches(changed, "Rule.__repr__", "src/rules.py"), true);
  assert.equal(symbolMatches(changed, "__repr__", "src/other.py"), false);
  assert.equal(symbolMatches(changed, "__str__", "src/rules.py"), false);
  assert.equal(symbolMatches(["a/m.py#outer.<locals>.inner"], "inner", "a/m.py"), true);
  assert.equal(symbolMatches([], "x", "a.py"), false);
});
