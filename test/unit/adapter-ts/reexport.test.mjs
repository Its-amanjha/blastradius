import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { Declarations, parse } from "../../../dist/adapters/typescript/syntax.js";
import { discover } from "../../../dist/core/discover.js";

/**
 * `test/fixtures/robust-ts-reexport` is the shape a published React component library has:
 * an implementation (`Button.js`) with a sibling declaration file (`Button.d.ts`), re-exported by
 * two barrels, one of them through `export *` and `export * as`. `expected.json` is the key.
 */
const expected = JSON.parse(readFileSync(new URL("../../fixtures/robust-ts-reexport/expected.json", import.meta.url), "utf8"));
const edgeKey = ({ from, to, kind, confidence }) => [from, to, kind, confidence].join(" ");

function load(t) {
  const original = path.resolve("test/fixtures/robust-ts-reexport");
  const root = mkdtempSync(path.join(os.tmpdir(), "br ts reexport "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(original, root, { recursive: true });
  const ctx = { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn() {} };
  return { root, ctx };
}

async function graph(t) {
  const { root, ctx } = load(t);
  const files = discover(root, [adapter]).byAdapter.get(adapter.id);
  const modules = await adapter.moduleGraph(files, ctx);
  const symbols = files.flatMap(file => new Declarations(parse(file.path, readFileSync(file.abs, "utf8")), file.path)
    .all().map(({ node }) => node.id));
  const uses = await adapter.resolveUses(symbols, files, ctx);
  return { modules, uses };
}

const moduleEdges = expected.edges.filter(edge => edge.kind === "imports");
const symbolEdges = expected.edges.filter(edge => edge.kind !== "imports");

test("the fixture matches its expected.json", async t => {
  const { modules, uses } = await graph(t);
  assert.deepEqual(modules.edges.map(edgeKey).sort(), moduleEdges.map(edgeKey).sort());
  assert.deepEqual(uses.edges.map(edgeKey).sort(), symbolEdges.map(edgeKey).sort());
  assert.deepEqual(modules.unverified, expected.unverified);
  assert.deepEqual(uses.unverified, expected.unverified);
});

test("a declaration file resolves to the implementation next to it", async t => {
  const { modules } = await graph(t);
  const imports = modules.edges.filter(edge => edge.kind === "imports")
    .map(edge => [edge.from, edge.to].join(" -> "));
  assert.ok(imports.includes("src/Button/index.js -> src/Button/Button.js"), imports.join("\n"));
  assert.ok(imports.includes("src/index.js -> src/Button/index.js"), imports.join("\n"));
  assert.ok(imports.includes("src/index.js -> src/Chip/index.ts"), imports.join("\n"));
  // Nothing resolved to a `.d.ts`: those files are not analysed, so the link would be lost.
  assert.ok(modules.edges.every(edge => !edge.to.endsWith(".d.ts") && !edge.from.endsWith(".d.ts")));
});

test("a re-exported symbol keeps its users at the declaring file", async t => {
  const { uses } = await graph(t);
  const edges = uses.edges.map(edge => [edge.from, edge.to, edge.kind, edge.confidence].join(" ")).sort();
  assert.deepEqual(edges, [
    "src/App.js#App src/Button/Button.js#Button calls resolved",
    "src/app/Header.tsx#Header src/Button/Button.js#Button renders resolved",
    "src/app/Header.tsx#Header src/Chip/Chip.tsx#Chip renders resolved",
  ]);
  // A file that only re-exports never appears as a dependent of the symbol it passes on.
  assert.ok(uses.edges.every(edge => !edge.from.includes("index.")), edges.join("\n"));
});
