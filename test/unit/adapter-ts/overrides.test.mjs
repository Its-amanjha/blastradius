import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { Declarations, parse } from "../../../dist/adapters/typescript/syntax.js";
import { discover } from "../../../dist/core/discover.js";
import { GraphStore } from "../../../dist/core/graph.js";
import { rankAffected } from "../../../dist/core/risk.js";
import { reverseBfs } from "../../../dist/core/traverse.js";

const edgeKey = ({ from, to, kind, confidence }) => [from, to, kind, confidence].join(" ");
const kinds = ["imports", "calls", "references", "extends", "implements", "renders", "tests"];

test("ts-regress-override", async t => {
  const original = path.resolve("test/fixtures", "ts-regress-override");
  const root = mkdtempSync(path.join(os.tmpdir(), "br ts override "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(original, root, { recursive: true });
  const expected = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const ctx = { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn: () => {} };
  const files = discover(root, [adapter]).byAdapter.get(adapter.id);
  const modules = await adapter.moduleGraph(files, ctx);
  const targets = [...new Set(files.flatMap(file =>
    new Declarations(parse(file.path, readFileSync(file.abs, "utf8")), file.path).all().map(({ node }) => node.id)))];
  const symbols = await adapter.resolveUses(targets, files, ctx);
  assert.deepEqual(symbols.edges.map(edgeKey).sort(), expected.edges.map(edgeKey).sort());

  // Query one changed symbol, the way `br changed` does, so "Can't prove" reflects this
  // change rather than every overridden method in the fixture.
  const changeCtx = { root, cacheDir: path.join(root, "override change cache"),
    runnerGateOpen: false, warn: () => {} };
  const changed = await adapter.resolveUses([expected.scenarios[0].change.id], files, changeCtx);
  const verified = new Map([...modules.unverified, ...changed.unverified].map(site =>
    [JSON.stringify([site.file, site.line, site.reason]), site]));
  assert.equal(verified.size, expected.unverified.length, JSON.stringify([...verified.values()]));
  for (const { file, line, reasonContains } of expected.unverified) {
    assert.ok([...verified.values()].some(site => site.file === file && site.line === line &&
      site.reason.includes(reasonContains)), JSON.stringify([...verified.values()]));
  }

  // The symbol graph alone: the answer key asserts no file-level import edges (C6.6).
  const store = new GraphStore();
  store.add(symbols);
  const scenario = expected.scenarios[0];
  const traversal = reverseBfs(store, [scenario.change.id], { maxDepth: 3, kinds });
  const isTestNode = node => !!node.isTest || node.kind === "test";
  const ranked = rankAffected({ store, changed: [scenario.change], reached: traversal.reached, isTestNode });
  const affected = ranked.affected.map(({ id, distance, risk }) => [id, distance, risk]).sort();
  assert.deepEqual(affected, scenario.affected.map(({ id, distance, risk }) => [id, distance, risk]).sort());
  const tests = ranked.graphTests.map(({ file, confidence }) => [file, confidence]).sort();
  assert.deepEqual(tests, scenario.tests.map(({ file, confidence }) => [file, confidence]).sort());
  // Reached only through the inferred dispatch hop: never upgraded to resolved.
  assert.ok(ranked.graphTests.every(candidate => candidate.confidence === "inferred"));
});
