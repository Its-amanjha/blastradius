import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isTestFile } from "../../../dist/adapters/typescript/files.js";
import { countTestFiles, isJsTestFile } from "../../../dist/runners/paths.js";

/**
 * "Tests to run: X of Y" is only honest when the denominator counts the files the selector picks.
 * These are the two predicates that must agree.
 */
const paths = [
  "src/addDays/test.ts",
  "src/add/test.tp.ts",
  "src/cart.test.ts",
  "src/cart.test.tsx",
  "src/cart.spec.mts",
  "src/cart.spec.cjs",
  "src/__tests__/cart.ts",
  "src/__tests__/deep/cart.ts",
  "e2e/checkout.spec.ts",
  "e2e/helpers/setup.ts",
  "src/cart.ts",
  "src/test-utils.ts",
  "src/contest.ts",
  "src/Button/index.js",
  "src/Button/Button.d.ts",
  "e2e/fixtures/data.json",
  "docs/readme.md",
];

test("the test-file selectors agree", () => {
  for (const file of paths) {
    assert.equal(isJsTestFile(file), isTestFile(file), file);
  }
  // The three conventions the adapter recognises are all counted.
  assert.ok(isJsTestFile("src/addDays/test.ts"));
  assert.ok(isJsTestFile("src/cart.test.ts"));
  assert.ok(isJsTestFile("e2e/checkout.spec.ts"));
  assert.ok(!isJsTestFile("src/cart.ts"));
});

test("the denominator counts a sibling test.ts", t => {
  const root = mkdtempSync(path.join(tmpdir(), "br counts "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  mkdirSync(path.join(root, "src", "addDays"), { recursive: true });
  writeFileSync(path.join(root, "src", "addDays", "index.ts"), "export const one = 1;\n");
  writeFileSync(path.join(root, "src", "addDays", "test.ts"), "import { one } from './index';\n");
  writeFileSync(path.join(root, "src", "other.test.ts"), "export const t = 1;\n");
  writeFileSync(path.join(root, "src", "other.ts"), "export const o = 1;\n");
  assert.equal(countTestFiles(root, "js"), 2);
});
