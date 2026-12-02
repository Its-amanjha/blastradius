/**
 * Links that used to be missed or wrongly guessed on real test suites:
 *
 *   from pkg import web; app = web.Application(); app.go()  -> Application.go (re-exported class)
 *   next(it) in a file that never imports `next`            -> no guess at Reader.next or a `next` function
 *   raise Sub(...) where Sub inherits Base.__repr__          -> no link to Base.__repr__
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import { makeContext, pythonFiles, pythonSkip, removeDir, tempDir, writeTree } from "./harness.mjs";

const skip = await pythonSkip();
const cleanups = [];
after(() => {
  for (const dir of cleanups) removeDir(dir);
});

async function uses(files, targets) {
  const root = tempDir("br-py-precision-");
  const cacheDir = tempDir("br-py-precision-cache-");
  cleanups.push(root, cacheDir);
  writeTree(root, files);
  const refs = pythonFiles(root);
  const ctx = makeContext(root, cacheDir);
  await pythonAdapter.moduleGraph(refs, ctx);
  const graph = await pythonAdapter.resolveUses(targets, refs, ctx);
  return graph.edges.map((e) => `${e.from} -> ${e.to} (${e.kind} ${e.confidence})`);
}

test("a class re-exported by an imported submodule types the receiver", { skip }, async () => {
  const edges = await uses({
    "pkg/__init__.py": "",
    "pkg/web.py": "from .app import Application\n",
    "pkg/app.py": "class Application:\n    def go(self):\n        return 1\n",
    "tests/test_app.py": "from pkg import web\n\n\ndef test_go():\n    app = web.Application()\n    app.go()\n",
  }, ["pkg/app.py#Application.go"]);
  assert.ok(edges.includes("tests/test_app.py#test_go -> pkg/app.py#Application.go (calls inferred)"), edges.join("\n"));
});

test("a bare builtin call never name-matches a method or a same-named function", { skip }, async () => {
  const edges = await uses({
    "pkg/__init__.py": "",
    "pkg/reader.py": "class Reader:\n    def next(self):\n        return 1\n\n\ndef open(path):\n    return path\n",
    "tests/test_iter.py": "def test_iter():\n    it = iter([1])\n    next(it)\n    open('x')\n",
  }, ["pkg/reader.py#Reader.next", "pkg/reader.py#open"]);
  assert.deepEqual(edges.filter((e) => e.includes("name-match")), []);
});

test("building a subclass does not link to an inherited __repr__", { skip }, async () => {
  const edges = await uses({
    "pkg/__init__.py": "",
    "pkg/errors.py": "class Base(Exception):\n    def __repr__(self):\n        return 'b'\n\n\nclass Sub(Base):\n    pass\n",
    "pkg/use.py": "from pkg.errors import Sub\n\n\ndef fail():\n    raise Sub()\n\n\ndef show():\n    s = Sub()\n    return repr(s)\n",
  }, ["pkg/errors.py#Base.__repr__"]);
  const toRepr = edges.filter((e) => e.includes("-> pkg/errors.py#Base.__repr__"));
  assert.ok(!toRepr.some((e) => e.startsWith("pkg/errors.py#Sub ")), toRepr.join("\n"));
  assert.ok(!toRepr.some((e) => e.startsWith("pkg/use.py#fail ")), toRepr.join("\n"));
  assert.ok(toRepr.some((e) => e.startsWith("pkg/use.py#show ")), toRepr.join("\n"));
});

test("attribute annotations, copies of attributes and typed parameters type a receiver", { skip }, async () => {
  const edges = await uses({
    "pkg/__init__.py": "",
    "pkg/m.py": [
      "class Info:",
      "    def go(self):",
      "        return 1",
      "",
      "",
      "class Req:",
      "    _info: \"Info | None\" = None",
      "",
      "    def __init__(self, message: Info) -> None:",
      "        self._message = message",
      "",
      "    def a(self):",
      "        return self._info.go()",
      "",
      "    def b(self):",
      "        info = self._info",
      "        return info.go()",
      "",
      "    def c(self):",
      "        return self._message.go()",
      "",
    ].join("\n"),
  }, ["pkg/m.py#Info.go"]);
  for (const from of ["a", "b", "c"]) {
    assert.ok(edges.includes(`pkg/m.py#Req.${from} -> pkg/m.py#Info.go (calls inferred)`), edges.join("\n"));
  }
});

test("reading a property, cached_property or reify links to its body", { skip }, async () => {
  const edges = await uses({
    "pkg/__init__.py": "",
    "pkg/m.py": [
      "def reify(f):",
      "    return property(f)",
      "",
      "",
      "class Info:",
      "    @property",
      "    def current(self):",
      "        return 1",
      "",
      "    @reify",
      "    def lazy(self):",
      "        return 2",
      "",
      "    def plain(self):",
      "        return 3",
      "",
      "",
      "def use(info: Info):",
      "    return info.current, info.lazy, info.plain",
      "",
    ].join("\n"),
  }, ["pkg/m.py#Info.current", "pkg/m.py#Info.lazy", "pkg/m.py#Info.plain"]);
  assert.ok(edges.includes("pkg/m.py#use -> pkg/m.py#Info.current (calls inferred)"), edges.join("\n"));
  assert.ok(edges.includes("pkg/m.py#use -> pkg/m.py#Info.lazy (calls inferred)"), edges.join("\n"));
  assert.ok(!edges.some((e) => e.includes("-> pkg/m.py#Info.plain")), edges.join("\n"));
});
