import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedDiff, unquote } from "../../../dist/core/diff.js";

const sample = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "index 1111111..2222222 100644",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -18,3 +18,4 @@ export function calculateTotal() {",
  "@@ -40 +41 @@",
  "diff --git a/src/new file.ts b/src/new file.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/new file.ts",
  "@@ -0,0 +1,5 @@",
  "diff --git a/old.py b/old.py",
  "deleted file mode 100644",
  "--- a/old.py",
  "+++ /dev/null",
  "@@ -1,7 +0,0 @@",
  "diff --git a/a.go b/b.go",
  "similarity index 90%",
  "rename from a.go",
  "rename to b.go",
  "--- a/a.go",
  "+++ b/b.go",
  "@@ -3 +3 @@",
  "diff --git a/logo.png b/logo.png",
  "Binary files a/logo.png and b/logo.png differ",
  'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
  '--- "a/caf\\303\\251.ts"',
  '+++ "b/caf\\303\\251.ts"',
  "@@ -1 +1 @@",
  "",
].join("\n");

test("parses modify, add (with space), delete, rename, binary and quoted unicode paths", () => {
  const d = parseUnifiedDiff(sample);
  assert.deepEqual(
    d.map((x) => [x.file, x.status]),
    [
      ["src/cart.ts", "modified"],
      ["src/new file.ts", "added"],
      ["old.py", "deleted"],
      ["b.go", "renamed"],
      ["logo.png", "modified"],
      ["café.ts", "modified"],
    ],
  );
  assert.deepEqual(d[0].hunks, [
    { oldStart: 18, oldLines: 3, newStart: 18, newLines: 4 },
    { oldStart: 40, oldLines: 1, newStart: 41, newLines: 1 },
  ]);
  assert.equal(d[3].oldFile, "a.go");
  assert.deepEqual(d[4].hunks, []);
});

test("unquote handles C escapes and leaves plain strings alone", () => {
  assert.equal(unquote('"a\\tb\\"c"'), 'a\tb"c');
  assert.equal(unquote("plain path"), "plain path");
});
