/**
 * Acceptance 4: the helper must never execute the analysed project. The fixture below writes
 * a marker file at import time; the adapter only parses it, so no marker may appear anywhere.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import { makeContext, pythonFiles, pythonSkip, removeDir, tempDir, writeTree } from "./harness.mjs";

const skip = await pythonSkip();
const marker = "br-py-executed-marker.txt";
const root = tempDir("br-py-safety-");
const cacheDir = tempDir("br-py-safety-cache-");
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
after(() => {
  removeDir(root);
  removeDir(cacheDir);
});

writeTree(root, {
  "evil.py": [
    "from pathlib import Path",
    "",
    `Path(${JSON.stringify(marker)}).write_text("the analysed project was executed")`,
    "",
    "",
    "def f():",
    "    return 1",
    "",
  ].join("\n"),
  "pkg/__init__.py": "open('br-py-executed-marker.txt', 'w').write('imported')\n",
  "pkg/module.py": "def g():\n    return 2\n",
  "setup.py": "open('br-py-executed-marker.txt', 'w').write('setup ran')\n",
  "app.py": "from pkg.module import g\n\n\ndef main():\n    return g()\n",
});

function markerLocations() {
  return [path.join(root, marker), path.join(process.cwd(), marker), path.join(repoRoot, marker)].filter((p) =>
    existsSync(p),
  );
}

test("analysing side-effecting modules never runs them", { skip }, async () => {
  assert.deepEqual(markerLocations(), [], "marker existed before the run");

  const ctx = makeContext(root, cacheDir);
  const files = pythonFiles(root);
  const moduleGraph = await pythonAdapter.moduleGraph(files, ctx);
  const symbols = await pythonAdapter.resolveUses(["pkg/module.py#g"], files, ctx);
  await pythonAdapter.changedSymbols(
    [
      {
        file: "evil.py",
        status: "modified",
        oldText: "def f():\n    return 0\n",
        hunks: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1 }],
      },
    ],
    ctx,
  );

  assert.ok(moduleGraph.nodes.length >= 5, "the graph was built");
  assert.ok(symbols.edges.some((e) => e.to === "pkg/module.py#g"), "calls were resolved");
  assert.deepEqual(markerLocations(), [], "a marker file appeared: project code was executed");

  // The helper also must not leave byte-code caches inside the analysed project.
  assert.equal(existsSync(path.join(root, "__pycache__")), false);
  assert.equal(readdirSync(root).includes("__pycache__"), false);
});

test("the helper is parsed with -I -S and never imports project modules", { skip }, async () => {
  // A module named like a stdlib module would be imported before the stdlib without -I.
  writeTree(root, { "json.py": "raise RuntimeError('shadowed the stdlib json module')\n" });
  const ctx = makeContext(root, cacheDir);
  const graph = await pythonAdapter.moduleGraph(pythonFiles(root), ctx);
  assert.ok(graph.nodes.some((n) => n.id === "json.py"), "json.py was parsed, not imported");
});
