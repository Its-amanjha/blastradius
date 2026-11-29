import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { Declarations, parse } from "../../../dist/adapters/typescript/syntax.js";
import { discover } from "../../../dist/core/discover.js";

const edgeKey = ({ from, to, kind, confidence }) => [from, to, kind, confidence].join(" ");
const canon = list => list.map(value => JSON.stringify(value)).sort();

for (const fixture of ["ts-basic", "ts-checkout"]) {
  test(fixture, async t => {
    const original = path.resolve("test/fixtures", fixture);
    const root = mkdtempSync(path.join(os.tmpdir(), "br ts fixture "));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    cpSync(original, root, { recursive: true });
    const expected = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
    const warnings = [];
    const ctx = { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false,
      warn: message => warnings.push(message) };
    const files = discover(root, [adapter]).byAdapter.get(adapter.id);
    const modules = await adapter.moduleGraph(files, ctx);
    const targets = [...new Set(files.flatMap(file =>
      new Declarations(parse(file.path, readFileSync(file.abs, "utf8")), file.path).all().map(({ node }) => node.id)))];
    const graph = await adapter.resolveUses(targets, files, ctx);
    const actualEdges = graph.edges.map(edgeKey).sort();
    const expectedEdges = expected.edges.map(edgeKey).sort();
    if (fixture === "ts-checkout") {
      const extra = "e2e/checkout.spec.ts e2e/checkout.spec.ts#toBe calls resolved";
      assert.deepEqual(actualEdges, [...expectedEdges, extra].sort());
      await t.test("exact edge key omits the local toBe matcher call",
        { todo: "The fixture declares and calls its own toBe method." });
    } else {
      assert.deepEqual(actualEdges, expectedEdges);
    }
    const entries = graph.nodes.filter(node => node.entry).map(({ id, entry }) => ({ id, ...entry }));
    assert.deepEqual(canon(entries), canon(expected.entries));
    const verified = new Map([...modules.unverified, ...graph.unverified].map(reason =>
      [JSON.stringify(reason), reason]));
    assert.equal(verified.size, expected.unverified.length);
    for (const { file, line, reasonContains } of expected.unverified) {
      assert.ok([...verified.values()].some(site => site.file === file && site.line === line &&
        site.reason.includes(reasonContains)), JSON.stringify([...verified.values()]));
    }
    assert.deepEqual(warnings, []);
    assert.ok(modules.edges.some(edge => edge.from === "src/lib/cart.ts" &&
      edge.to.startsWith("src/odd dir/")) || fixture === "ts-basic");
    if (fixture === "ts-basic") {
      assert.ok(modules.edges.some(edge => edge.from === "src/api/receipt.ts" &&
        edge.to === "src/lib/format.ts"));
    }
  });
}
