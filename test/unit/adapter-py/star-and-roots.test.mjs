/**
 * Two rules behind the layout fixes:
 *
 *   `from x import *`  — which names it brings in, and when the names cannot be listed at all
 *   multi-root         — source roots, namespace packages spanning roots, and names that two
 *                        projects both claim (never silently `resolved`)
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import {
  makeContext,
  pythonFiles,
  pythonSkip,
  removeDir,
  tempDir,
  writeTree,
} from "./harness.mjs";

const skip = await pythonSkip();
const cleanups = [];
after(() => {
  for (const dir of cleanups) removeDir(dir);
});

function project(files) {
  const root = tempDir("br-py-layout-");
  const cacheDir = tempDir("br-py-layout-cache-");
  cleanups.push(root, cacheDir);
  writeTree(root, files);
  return { root, cacheDir, files: pythonFiles(root) };
}

async function graphOf(files, ctx) {
  const moduleGraph = await pythonAdapter.moduleGraph(files, ctx);
  const symbols = await pythonAdapter.resolveUses([], files, ctx);
  return { moduleGraph, symbols };
}

const rows = (graph) => graph.edges.map((e) => `${e.from} -> ${e.to} (${e.kind} ${e.confidence})`);

test("star import: names come from a written-out __all__", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "a.py": "__all__ = ['kept']\n\n\ndef kept():\n    return 1\n\n\ndef dropped():\n    return 2\n",
    "b.py": "from a import *\n\n\nclass Sub(kept):\n    pass\n\n\ndef use():\n    return dropped()\n",
  });
  const { moduleGraph, symbols } = await graphOf(files, makeContext(root, cacheDir));
  // `kept` is exported, so it is a base class; `dropped` is not.
  assert.ok(rows(symbols).includes("b.py#Sub -> a.py#kept (extends inferred)"), rows(symbols).join("\n"));
  assert.ok(!rows(symbols).some((row) => row.includes("-> a.py#dropped")), rows(symbols).join("\n"));
  assert.deepEqual(moduleGraph.unverified, [], "a written-out __all__ is readable");
});

test("star import: without __all__ the public top-level names are used, private ones are not", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "a.py": "def public():\n    return 1\n\n\ndef _private():\n    return 2\n",
    "b.py": "from a import *\n\n\ndef use():\n    return public()\n\n\ndef hidden():\n    return _private()\n",
  });
  const { moduleGraph, symbols } = await graphOf(files, makeContext(root, cacheDir));
  assert.ok(rows(symbols).includes("b.py#use -> a.py#public (calls inferred)"), rows(symbols).join("\n"));
  assert.ok(!rows(symbols).some((row) => row.includes("-> a.py#_private")), rows(symbols).join("\n"));
  assert.deepEqual(moduleGraph.unverified, []);
});

test("star import: a computed __all__ is reported under Can't prove", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "a.py": "__all__ = [name for name in ('x',)]\n\n\ndef x():\n    return 1\n",
    "b.py": "from a import *\n\n\ndef use():\n    return x()\n",
  });
  const { symbols } = await graphOf(files, makeContext(root, cacheDir));
  assert.deepEqual(
    symbols.unverified.map((u) => [u.file, u.line, u.reason]),
    [["b.py", 1, "names from import * can't be listed"]],
  );
  assert.ok(!rows(symbols).some((row) => row.includes("-> a.py#x")), "no name is guessed");
});

test("star import: a module that cannot be read is reported under Can't prove", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "b.py": "from third_party_lib import *\n\n\ndef use():\n    return unknown()\n",
  });
  const { symbols } = await graphOf(files, makeContext(root, cacheDir));
  assert.deepEqual(
    symbols.unverified.map((u) => [u.file, u.line, u.reason]),
    [["b.py", 1, "names from import * can't be listed"]],
  );
});

test("multi root: a namespace package spanning two roots resolves from both", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "api/src/ns/trace/__init__.py": "class Tracer:\n    def start(self):\n        return 1\n",
    "sdk/src/ns/sdk/__init__.py": "from ns.trace import Tracer\n\n\nclass Provider(Tracer):\n    pass\n",
    "sdk/src/app.py": "from ns.sdk import Provider\nfrom ns.trace import Tracer\n\n\ndef go():\n    return Provider(), Tracer()\n",
  });
  const { moduleGraph, symbols } = await graphOf(files, makeContext(root, cacheDir));
  const all = rows(moduleGraph);
  assert.ok(all.includes("sdk/src/ns/sdk/__init__.py -> api/src/ns/trace/__init__.py (imports resolved)"), all.join("\n"));
  assert.ok(all.includes("sdk/src/app.py -> api/src/ns/trace/__init__.py (imports resolved)"), all.join("\n"));
  assert.ok(
    rows(symbols).includes("sdk/src/ns/sdk/__init__.py#Provider -> api/src/ns/trace/__init__.py#Tracer (extends resolved)"),
    rows(symbols).join("\n"),
  );
  assert.deepEqual(moduleGraph.unverified, []);
});

test("multi root: a name two projects claim is inferred in its own project and name-match elsewhere", { skip },
  async () => {
    const { files, root, cacheDir } = project({
      "proj/a/src/shared/__init__.py": "VALUE = 'a'\n",
      "proj/b/src/shared/__init__.py": "VALUE = 'b'\n",
      "proj/a/src/app_a/__init__.py": "from shared import VALUE\n\n\ndef f():\n    return VALUE\n",
      "proj/b/src/app_b/__init__.py": "from shared import VALUE\n\n\ndef g():\n    return VALUE\n",
      "outside.py": "from shared import VALUE\n\n\ndef h():\n    return VALUE\n",
    });
    const { moduleGraph } = await graphOf(files, makeContext(root, cacheDir));
    const all = rows(moduleGraph);
    // Each project imports its own `shared`, and neither edge claims to be proven.
    assert.ok(all.includes("proj/a/src/app_a/__init__.py -> proj/a/src/shared/__init__.py (imports inferred)"), all.join("\n"));
    assert.ok(all.includes("proj/b/src/app_b/__init__.py -> proj/b/src/shared/__init__.py (imports inferred)"), all.join("\n"));
    // A file outside both projects cannot be settled by layout.
    const outside = moduleGraph.edges.find((edge) => edge.from === "outside.py");
    assert.ok(outside, all.join("\n"));
    assert.equal(outside.confidence, "name-match");
    const note = moduleGraph.unverified.find((u) => u.file === "outside.py");
    assert.ok(note, JSON.stringify(moduleGraph.unverified));
    assert.match(note.reason, /ambiguous module name \(2 files: proj\/a\/src\/shared\/__init__\.py, proj\/b\/src\/shared\/__init__\.py\)/);
  });

test("multi root: a project file marks its folder as a source root", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "pkg/pyproject.toml": "[project]\nname = 'pkg'\n",
    "pkg/handlers/orders.py": "def place():\n    return 1\n",
    "pkg/tests/test_orders.py": "from handlers.orders import place\n\n\ndef test_place():\n    assert place() == 1\n",
  });
  const { moduleGraph } = await graphOf(files, makeContext(root, cacheDir));
  const all = rows(moduleGraph);
  assert.ok(all.includes("pkg/tests/test_orders.py -> pkg/handlers/orders.py (imports resolved)"), all.join("\n"));
});
