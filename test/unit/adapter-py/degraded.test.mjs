/**
 * Acceptance 3: degraded mode. With BLASTRADIUS_PYTHON pointing at a
 * non-existent file and PATH emptied, the adapter still returns graphs, warns once, and never
 * throws. Imports are `inferred`, calls are `name-match` only.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import { makeContext, pythonFiles, removeDir, tempDir, writeTree } from "./harness.mjs";

const root = tempDir("br-py-degraded-");
const cacheDir = tempDir("br-py-degraded-cache-");
after(() => {
  removeDir(root);
  removeDir(cacheDir);
});

writeTree(root, {
  "pkg/__init__.py": "",
  "pkg/impl.py": "def helper():\n    return 1\n",
  "pkg/unused.py": "import os\n\n\ndef spare():\n    return 2\n",
  "app.py": "from pkg.impl import helper\n\n\ndef main():\n    return helper()\n",
});
const files = pythonFiles(root);

async function withoutPython(body) {
  const saved = { py: process.env.BLASTRADIUS_PYTHON, path: process.env.PATH };
  process.env.BLASTRADIUS_PYTHON = path.join(tmpdir(), "blastradius-no-python", process.platform === "win32" ? "python.exe" : "python");
  process.env.PATH = "";
  try {
    return await body();
  } finally {
    if (saved.py === undefined) delete process.env.BLASTRADIUS_PYTHON;
    else process.env.BLASTRADIUS_PYTHON = saved.py;
    process.env.PATH = saved.path;
  }
}

test("degraded mode reports why and stays a low-fidelity toolchain", { skip: false }, async () => {
  const caps = await withoutPython(() => pythonAdapter.capabilities());
  assert.equal(caps.available, false);
  assert.equal(caps.fidelity, "low");
  assert.match(caps.degradedReason ?? "", /python unavailable/);
});

test("degraded moduleGraph: file nodes, inferred imports, one warning", async () => {
  const warns = [];
  const graph = await withoutPython(async () => {
    const ctx = makeContext(root, cacheDir, warns);
    const moduleGraph = await pythonAdapter.moduleGraph(files, ctx);
    const symbols = await pythonAdapter.resolveUses(["pkg/impl.py#helper"], files, ctx);
    return { moduleGraph, symbols };
  });

  assert.equal(warns.length, 1, warns.join("\n"));
  assert.match(warns[0], /line scanning/);

  const fileIds = graph.moduleGraph.nodes.map((n) => n.id).sort();
  assert.deepEqual(
    fileIds,
    ["app.py", "pkg/__init__.py", "pkg/impl.py", "pkg/unused.py"],
    "every file still gets a node",
  );
  const imports = graph.moduleGraph.edges.map((e) => [e.from, e.to, e.confidence]);
  assert.deepEqual(imports, [["app.py", "pkg/impl.py", "inferred"]]);

  const ids = graph.symbols.nodes.map((n) => n.id);
  assert.ok(ids.includes("pkg/impl.py#helper"), ids.join(", "));
  assert.ok(ids.includes("app.py#main"), ids.join(", "));
  const calls = graph.symbols.edges.map((e) => [e.from, e.to, e.kind, e.confidence]);
  assert.deepEqual(calls, [["app.py", "pkg/impl.py#helper", "calls", "name-match"]]);
});

test("degraded changedSymbols returns [] instead of throwing", async () => {
  const warns = [];
  const out = await withoutPython(() =>
    pythonAdapter.changedSymbols(
      [{ file: "app.py", status: "modified", hunks: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }], oldText: "x = 1\n" }],
      makeContext(root, cacheDir, warns),
    ),
  );
  assert.deepEqual(out, []);
  assert.equal(warns.length, 1);
});

test("degraded testSelector still recognises test files", async () => {
  const selector = await pythonAdapter.testSelector(makeContext(root, cacheDir));
  assert.equal(selector.isTestFile("tests/test_cart.py"), true);
  // conftest.py holds fixtures, not tests: its symbols must stay in `affected` (answer keys).
  assert.equal(selector.isTestFile("tests/conftest.py"), false);
  assert.equal(selector.isTestFile("shop/cart_test.py"), true);
  assert.equal(selector.isTestFile("shop/cart.py"), false);
  assert.deepEqual(await selector.plan(["tests/test_cart.py"], makeContext(root, cacheDir)), []);
});
