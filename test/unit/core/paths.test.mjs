import { test } from "node:test";
import assert from "node:assert/strict";
import { toPosix, relPosix, isInside, pathKey, compareStrings } from "../../../dist/core/paths.js";

test("toPosix and relPosix normalise separators", () => {
  assert.equal(toPosix("src\\lib\\cart.ts"), "src/lib/cart.ts");
  assert.equal(relPosix("/proj", "/proj/src/a b.ts"), "src/a b.ts");
});

test("isInside rejects escapes", () => {
  assert.equal(isInside("/proj", "/proj/src/a.ts"), true);
  assert.equal(isInside("/proj", "/proj"), true);
  assert.equal(isInside("/proj", "/other/a.ts"), false);
  assert.equal(isInside("/proj", "/proj/../x"), false);
});

test("pathKey folds case only on case-insensitive platforms", () => {
  assert.equal(pathKey("Src/A.ts", "win32"), "src/a.ts");
  assert.equal(pathKey("Src/A.ts", "linux"), "Src/A.ts");
});

test("compareStrings is locale independent", () => {
  assert.deepEqual(["b", "B", "a"].sort(compareStrings), ["B", "a", "b"]);
});
