/**
 * Acceptance 2: `changedSymbols` maps hunks to the innermost def/class and classifies the
 * change with the helper's canonical signature: body, signature, added, deleted,
 * module-level, a decorator line and a method in a class.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import { makeContext, pythonFiles, pythonSkip, removeDir, tempDir, writeTree } from "./harness.mjs";

const skip = await pythonSkip();
const root = tempDir("br-py-changes-");
const cacheDir = tempDir("br-py-changes-cache-");
after(() => {
  removeDir(root);
  removeDir(cacheDir);
});

function diff(file, hunks, status = "modified", oldText) {
  return { file, status, hunks, oldText };
}

test("module fact batches preserve historical signatures across worktree revisions", { skip }, async () => {
  const current = "def f(value):\n    return value\n";
  writeTree(root, { "history.py": current });
  const files = pythonFiles(root).filter(file => file.path === "history.py");
  const before = "def f():\n    return 1\n";
  const hunk = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }];
  for (const [old, expected] of [[before, "signature"], [current, "body"], [before, "signature"]]) {
    const diffs = [diff("history.py", hunk, "modified", old)];
    const ctx = { ...makeContext(root, cacheDir), diffs };
    await pythonAdapter.moduleGraph(files, ctx);
    const [changed] = await pythonAdapter.changedSymbols(diffs, ctx);
    assert.equal(changed?.changeType, expected);
  }
});

const CASES = {
  "body.py": {
    old: "def f(a):\n    return a\n",
    next: "def f(a):\n    return a + 1\n",
    hunk: { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    expect: { id: "body.py#f", symbol: "f", kind: "function", changeType: "body", line: 1, exported: true, hunks: [[2, 2]] },
  },
  "signature.py": {
    old: "def f(a):\n    return a\n",
    next: "def f(a, b=1):\n    return a\n",
    hunk: { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
    expect: { id: "signature.py#f", symbol: "f", kind: "function", changeType: "signature", line: 1, exported: true, hunks: [[1, 1]] },
  },
  "added.py": {
    old: "x = 1\n",
    next: "x = 1\n\n\ndef g():\n    return 2\n",
    hunk: { oldStart: 1, oldLines: 0, newStart: 2, newLines: 4 },
    expect: { id: "added.py#g", symbol: "g", kind: "function", changeType: "added", line: 4, exported: true, hunks: [[2, 5]] },
  },
  "deleted.py": {
    old: "def gone():\n    return 1\n\n\ndef kept():\n    return 2\n",
    next: "def kept():\n    return 2\n",
    hunk: { oldStart: 1, oldLines: 3, newStart: 1, newLines: 0 },
    expect: { id: "deleted.py#gone", symbol: "gone", kind: "function", changeType: "removed", line: 1, exported: true, hunks: [[1, 3]] },
  },
  "module.py": {
    old: "x = 1\n",
    next: "x = 1\ny = 2\n",
    hunk: { oldStart: 1, oldLines: 0, newStart: 2, newLines: 1 },
    expect: { id: "module.py", symbol: "module.py", kind: "file", changeType: "body", line: 2, exported: false, hunks: [[2, 2]] },
  },
  "decorator.py": {
    old: "def f():\n    return 1\n",
    next: "@cache\ndef f():\n    return 1\n",
    hunk: { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 },
    expect: { id: "decorator.py#f", symbol: "f", kind: "function", changeType: "signature", line: 2, exported: true, hunks: [[1, 1]] },
  },
  "method.py": {
    old: "class C:\n    def m(self):\n        return 1\n",
    next: "class C:\n    def m(self):\n        return 2\n",
    hunk: { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 },
    expect: { id: "method.py#C.m", symbol: "C.m", kind: "method", changeType: "body", line: 2, exported: true, hunks: [[3, 3]] },
  },
  "overload.py": {
    old: "import typing as t\nclass B:\n    @t.overload\n    def g(self, k: str) -> str: ...\n    def g(self, k: t.Any) -> t.Any:\n        return k\n",
    next: "import typing as t\nclass B:\n    @t.overload\n    def g(self, k: str) -> str: ...\n    def g(self, k: t.Any) -> t.Any:\n        return k or \"\"\n",
    hunk: { oldStart: 6, oldLines: 1, newStart: 6, newLines: 1 },
    expect: { id: "overload.py#B.g", symbol: "B.g", kind: "method", changeType: "body", line: 5, exported: true, hunks: [[6, 6]] },
  },
};

const files = {};
for (const [name, c] of Object.entries(CASES)) files[name] = c.next;
writeTree(root, files);

const diffs = Object.entries(CASES).map(([name, c]) => diff(name, [c.hunk], "modified", c.old));

test("changedSymbols classifies every change type", { skip }, async () => {
  const out = await pythonAdapter.changedSymbols(diffs, makeContext(root, cacheDir));
  const byId = new Map(out.map((entry) => [entry.id, entry]));
  assert.deepEqual([...byId.keys()].sort(), Object.values(CASES).map((c) => c.expect.id).sort());
  for (const [name, c] of Object.entries(CASES)) {
    const got = byId.get(c.expect.id);
    assert.ok(got, `${name}: missing ${c.expect.id}`);
    assert.deepEqual(
      { id: got.id, symbol: got.symbol, kind: got.kind, changeType: got.changeType, line: got.line, exported: got.exported, hunks: got.hunks },
      c.expect,
      `${name}: ${JSON.stringify(got)}`,
    );
    assert.equal(got.file, name);
    assert.equal(got.language, "python");
  }
});

test("changedSymbols handles an added file and a deleted file", { skip }, async () => {
  const addedRoot = tempDir("br-py-changes-added-");
  writeTree(addedRoot, { "fresh.py": "def h():\n    return 1\n" });
  const added = await pythonAdapter.changedSymbols(
    [{ file: "fresh.py", status: "added", hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 }] }],
    makeContext(addedRoot, cacheDir),
  );
  assert.deepEqual(
    added.map((c) => [c.id, c.changeType]),
    [["fresh.py#h", "added"]],
  );

  const gone = await pythonAdapter.changedSymbols(
    [{ file: "fresh.py", status: "deleted", hunks: [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 }], oldText: "def h():\n    return 1\n" }],
    makeContext(addedRoot, cacheDir),
  );
  assert.deepEqual(
    gone.map((c) => [c.id, c.changeType]),
    [["fresh.py#h", "removed"]],
  );
  removeDir(addedRoot);
});

test("changedSymbols of an unparseable file still reports the file", { skip }, async () => {
  const brokenRoot = tempDir("br-py-changes-broken-");
  writeTree(brokenRoot, { "bad.py": "def broken(:\n" });
  const out = await pythonAdapter.changedSymbols(
    [{ file: "bad.py", status: "modified", hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }], oldText: "def broken(:\n" }],
    makeContext(brokenRoot, cacheDir),
  );
  assert.deepEqual(
    out.map((c) => [c.file, c.changeType, c.symbol]),
    [["bad.py", "body", "bad.py"]],
  );
  removeDir(brokenRoot);
});

test("changedSymbols ignores non-Python diffs", { skip }, async () => {
  const out = await pythonAdapter.changedSymbols(
    [{ file: "app.ts", status: "modified", hunks: [], oldText: "" }],
    makeContext(root, cacheDir),
  );
  assert.deepEqual(out, []);
});
