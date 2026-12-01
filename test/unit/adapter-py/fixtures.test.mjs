/**
 * Acceptance 1: run the Python adapter on the two hand-written fixture projects and compare
 * symbols, edges, entries and unverified sites exactly with expected.json.
 *
 * The answer keys are read-only for this WP. One `py-checkout` edge (the name-match link
 * between the two same-named `calculate_total` definitions) is still being fixed in the key, so
 * that single assertion is `todo` and the edge is excluded from the strict comparison.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import {
  edgeRows,
  entryRows,
  fixturePath,
  makeContext,
  pythonFiles,
  pythonSkip,
  removeDir,
  symbolNodes,
  tempDir,
} from "./harness.mjs";

const skip = await pythonSkip();
const cleanups = [];
after(() => {
  for (const dir of cleanups) removeDir(dir);
});

/** moduleGraph first (builds the module index), then resolveUses with no target filter. */
async function analyseFixture(name) {
  const root = fixturePath(name);
  const cacheDir = tempDir(`br-py-${name}-`);
  cleanups.push(cacheDir);
  const files = pythonFiles(root);
  const ctx = makeContext(root, cacheDir);
  const moduleGraph = await pythonAdapter.moduleGraph(files, ctx);
  const graph = await pythonAdapter.resolveUses([], files, ctx);
  assert.ok(moduleGraph.nodes.some((node) => node.kind === "file"));
  return { graph, expected: JSON.parse(readFileSync(`${root}/expected.json`, "utf8")), ctx };
}

function pick(row, expected) {
  const out = {};
  for (const key of expected) out[key] = row[key];
  return out;
}

/** The two hand-written keys plus every regression fixture shrunk from the real-repository hunt. */
const FIXTURES = [
  "py-basic",
  "py-checkout",
  "py-regress-class-instantiation",
  "py-regress-conftest-fixture",
  "py-regress-fixture-receiver",
  "py-regress-from-import-submodule",
  "py-regress-implicit-dunder",
  "py-regress-implicit-methods",
  "py-regress-local-receiver",
  "py-regress-loop-receiver",
  "py-regress-name-match-nested",
  "py-regress-name-match-parameter",
  "py-regress-overload-changetype",
  "py-regress-self-attribute",
  "py-regress-subscript-receiver",
  "py-regress-super-init",
  "py-regress-unknown-receiver",
  "robust-py-multi-root",
  "robust-py-star-import",
];

for (const name of FIXTURES) {
  test(`${name}: symbol nodes match expected.json`, { skip }, async () => {
    const { graph, expected } = await analyseFixture(name);
    const actual = symbolNodes(graph);
    const wanted = expected.nodes.map((n) => pick(n, ["id", "kind", "exported", "line"]));
    assert.deepEqual(
      actual,
      wanted.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      `${name}: symbol nodes differ`,
    );
  });

  test(`${name}: edges match expected.json`, { skip }, async () => {
    const { graph, expected } = await analyseFixture(name);
    const wanted = expected.edges
      .map((e) => pick(e, ["from", "to", "kind", "confidence", "line"]))
      .sort((a, b) =>
        a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.line - b.line,
      );
    assert.deepEqual(edgeRows(graph), wanted, `${name}: edges differ`);
  });

  test(`${name}: entries match expected.json`, { skip }, async () => {
    const { graph, expected } = await analyseFixture(name);
    const actual = entryRows(graph).map((e) => pick(e, ["id", "kind", "label", "file", "line"]));
    const wanted = expected.entries
      .map((e) => pick(e, ["id", "kind", "label", "file", "line"]))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    assert.deepEqual(actual, wanted, `${name}: entries differ`);
  });

  test(`${name}: unverified sites match expected.json`, { skip }, async () => {
    const { graph, expected } = await analyseFixture(name);
    const mine = graph.unverified.map((u) => ({ file: u.file, line: u.line, reason: u.reason }));
    assert.equal(mine.length, expected.unverified.length, `${name}: unverified count differs`);
    for (const want of expected.unverified) {
      const hit = mine.find(
        (u) => u.file === want.file && u.line === want.line && u.reason.toLowerCase().includes(want.reasonContains.toLowerCase()),
      );
      assert.ok(hit, `${name}: no unverified ${want.file}:${want.line} containing ${want.reasonContains}; got ${JSON.stringify(mine)}`);
    }
  });
}

test("py-basic: public-api entry is registered at the __all__ line", { skip }, async () => {
  const { graph } = await analyseFixture("py-basic");
  const entry = entryRows(graph).find((e) => e.id === "src/shop/cart.py#calculate_total");
  assert.deepEqual(entry, {
    id: "src/shop/cart.py#calculate_total",
    kind: "public-api",
    label: "shop.calculate_total",
    file: "src/shop/__init__.py",
    line: 9,
  });
});

test("py-checkout: entries carry the registration site (C6.2)", { skip }, async () => {
  const { graph } = await analyseFixture("py-checkout");
  const rows = entryRows(graph);
  assert.deepEqual(
    rows.map((e) => [e.id, e.file, e.line]),
    [
      ["shop/api/orders.py#place_order", "shop/api/orders.py", 10],
      ["shop/tasks.py#send_receipt", "shop/tasks.py", 8],
      ["shop/views.py#checkout_view", "shop/urls.py", 8],
    ],
  );
});

test("py-checkout: an unresolved bare call is a name-match guess; a duplicate definition is not", { skip }, async () => {
  const { graph } = await analyseFixture("py-checkout");
  const guesses = edgeRows(graph).filter((e) => e.to === "shop/cart.py#calculate_total" && e.confidence === "name-match");
  assert.deepEqual(guesses.map((e) => e.from), ["shop/legacy/report.py#legacy_report"]);
});

test("py-regress-conftest-fixture: a changed fixture reaches the tests that take it", { skip }, async () => {
  const root = fixturePath("py-regress-conftest-fixture");
  const cacheDir = tempDir("br-py-conftest-");
  cleanups.push(cacheDir);
  const files = pythonFiles(root);
  const ctx = makeContext(root, cacheDir);
  await pythonAdapter.moduleGraph(files, ctx);
  // What the pipeline passes when the fixture itself changed: the conftest is a candidate, the
  // test file that takes the fixture imports nothing and is not.
  const conftest = files.filter((file) => file.path === "tests/conftest.py");
  const graph = await pythonAdapter.resolveUses(["tests/conftest.py#calc"], conftest, ctx);
  const edges = edgeRows(graph).filter((edge) => edge.to === "tests/conftest.py#calc");
  assert.deepEqual(
    edges.map((edge) => [edge.from, edge.confidence]),
    [["tests/test_calc.py#test_calc", "inferred"]],
  );
});
