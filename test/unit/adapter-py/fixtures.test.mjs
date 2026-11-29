/**
 * Acceptance 1: run the Python adapter on the two hand-written fixture projects and compare
 * symbols, edges, entries and unverified sites exactly with expected.json.
 *
 * The answer keys are read-only for this WP. `py-checkout`'s key is being fixed upstream
 * (a name-match edge, entry file/line, the override test in a scenario); the assertions that
 * depend on the old key are marked `todo` with the reason instead of being edited.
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

for (const name of ["py-basic", "py-checkout"]) {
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
    const actual = entryRows(graph).map((e) => pick(e, ["id", "kind", "label"]));
    const wanted = expected.entries
      .map((e) => pick(e, ["id", "kind", "label"]))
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

test("py-checkout: the answer key still predates C6.2 entry file/line", { skip, todo: "expected.json entries have no file/line: the orchestrator is adding them" }, async () => {
  const { expected } = await analyseFixture("py-checkout");
  for (const entry of expected.entries) {
    assert.equal(typeof entry.file, "string", "entry.file missing from expected.json");
    assert.equal(typeof entry.line, "number", "entry.line missing from expected.json");
  }
});

test("py-checkout: the name-match edge to the legacy copy is not produced by C6.3", { skip, todo: "C6.3 only links unresolved bare *calls*; the legacy symbol is a duplicate definition the scenario lists as affected" }, async () => {
  const { graph } = await analyseFixture("py-checkout");
  const edge = edgeRows(graph).find((e) => e.to === "shop/cart.py#calculate_total" && e.confidence === "name-match");
  assert.ok(edge, "no name-match edge into shop/cart.py#calculate_total");
});
