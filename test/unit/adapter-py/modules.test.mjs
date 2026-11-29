/**
 * Module graph (brief §2/§3): module identity for src layouts, packages, namespace packages
 * and conftest boundaries; `imports` edges for imports that resolve to project files.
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
  const root = tempDir("br-py-modules-");
  const cacheDir = tempDir("br-py-modules-cache-");
  cleanups.push(root, cacheDir);
  writeTree(root, files);
  return { root, cacheDir, files: pythonFiles(root) };
}

test("src layout, relative imports, namespace packages, broken files", { skip }, async () => {
  const { root, cacheDir, files } = project({
    "src/pkg/__init__.py": "from .core import run\n\n__all__ = ['run']\n",
    "src/pkg/core.py": "from .sub.leaf import helper\n\n\ndef run():\n    return helper()\n",
    "src/pkg/sub/__init__.py": "",
    "src/pkg/sub/leaf.py": "from ..core import run\n\n\ndef helper():\n    return run\n",
    "src/pkg/lazy.py": "def f():\n    from .core import run\n    return run()\n",
    "src/pkg/bad.py": "from ..nope import x\n",
    "src/ns/pkg/mod.py": "def f():\n    return 1\n",
    "src/ns/pkg/other.py": "from .mod import f\n\n\ndef g():\n    return f()\n",
    "src/app/main.py": "from pkg.core import run\nfrom ns.pkg.mod import f\nimport pkg\n\n\ndef go():\n    return run(), f(), pkg\n",
    "tests/conftest.py": "import pytest\n",
    "src/broken.py": "def broken(:\n",
  });

  const graph = await pythonAdapter.moduleGraph(files, makeContext(root, cacheDir));
  const rows = graph.edges.map((e) => `${e.from} -> ${e.to} (${e.confidence})`);

  assert.ok(rows.includes("src/pkg/core.py -> src/pkg/sub/leaf.py (resolved)"), rows.join("\n"));
  assert.ok(rows.includes("src/pkg/sub/leaf.py -> src/pkg/core.py (resolved)"), rows.join("\n"));
  assert.ok(rows.includes("src/pkg/__init__.py -> src/pkg/core.py (resolved)"), rows.join("\n"));
  assert.ok(rows.includes("src/app/main.py -> src/pkg/core.py (resolved)"), rows.join("\n"));
  // Namespace package: no __init__.py, resolved by the src/-stripped alias.
  assert.ok(rows.includes("src/ns/pkg/other.py -> src/ns/pkg/mod.py (resolved)"), rows.join("\n"));
  assert.ok(rows.includes("src/app/main.py -> src/ns/pkg/mod.py (resolved)"), rows.join("\n"));
  // Function-scope import -> inferred.
  assert.ok(rows.includes("src/pkg/lazy.py -> src/pkg/core.py (inferred)"), rows.join("\n"));
  // The package itself, not a submodule, for `import pkg`.
  assert.ok(rows.includes("src/app/main.py -> src/pkg/__init__.py (resolved)"), rows.join("\n"));

  const names = new Map(graph.nodes.map((n) => [n.id, n.name]));
  assert.equal(names.get("src/pkg/core.py"), "pkg.core");
  assert.equal(names.get("src/pkg/sub/__init__.py"), "pkg.sub");
  assert.equal(names.get("tests/conftest.py"), "tests.conftest");
  assert.equal(names.get("src/ns/pkg/mod.py"), "ns.pkg.mod");

  assert.deepEqual(
    graph.unverified.map((u) => [u.file, u.line, u.reason]),
    [["src/pkg/bad.py", 1, "unresolved relative import (..nope)"]],
  );
  // A syntax-error file still gets a node and no edges; the run survives.
  assert.ok(graph.nodes.some((n) => n.id === "src/broken.py"));
});

test("moduleGraph output is deterministic and sorted", { skip }, async () => {
  const { root, cacheDir, files } = project({
    "pkg/a.py": "from .b import f\n",
    "pkg/b.py": "def f():\n    return 1\n",
  });
  const first = await pythonAdapter.moduleGraph(files, makeContext(root, cacheDir));
  const second = await pythonAdapter.moduleGraph(files, makeContext(root, cacheDir));
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.nodes.map((n) => n.id),
    ["pkg/a.py", "pkg/b.py"],
  );
});

test("resolveUses resolves through the remembered module index", { skip }, async () => {
  const { root, cacheDir, files } = project({
    "pkg/__init__.py": "from .impl import helper\n",
    "pkg/impl.py": "def helper():\n    return 1\n",
    "app.py": "from pkg import helper\n\n\ndef main():\n    return helper()\n",
  });
  const ctx = makeContext(root, cacheDir);
  await pythonAdapter.moduleGraph(files, ctx);
  const graph = await pythonAdapter.resolveUses(["pkg/impl.py#helper"], files, ctx);
  assert.deepEqual(
    graph.edges.map((e) => [e.from, e.to, e.kind, e.confidence]),
    [["app.py#main", "pkg/impl.py#helper", "calls", "inferred"]],
  );
});
