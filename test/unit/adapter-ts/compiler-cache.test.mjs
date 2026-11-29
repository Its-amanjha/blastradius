import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Analysis } from "../../../dist/adapters/typescript/modules.js";
import { Symbols } from "../../../dist/adapters/typescript/symbols.js";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { discover } from "../../../dist/core/discover.js";

test("unchanged TypeScript analysis skips import resolution and Program creation", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br compiler cache "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => writeFileSync(path.join(root, file), text);
  write("subject.ts", "export function first() {}\nexport function second() {}\n");
  write("consumer.ts", 'import { selected } from "./bridge.js";\nexport function useItem() { selected(); }\n');
  write("unrelated.ts", "export function unrelated() {}\n");
  write("bridge.d.ts", 'export { first as selected } from "./subject.js";\n');
  const files = discover(root, [adapter]).byAdapter.get(adapter.id);
  const candidates = files.filter(file => file.path !== "unrelated.ts");
  const target = ["subject.ts#first", "subject.ts#second"];
  const run = (warm = false) => {
    const analysis = new Analysis({ root, cacheDir: path.join(root, ".blastradius"),
      runnerGateOpen: false, warn() {} });
    if (warm) analysis.resolve = () => assert.fail("warm graph resolved an unchanged import");
    const modules = analysis.moduleGraph(files);
    const symbols = new Symbols(analysis);
    const graph = symbols.resolve(target, candidates);
    return { modules, symbols, graph };
  };

  const original = run();
  const program = original.symbols.programs.values().next().value?.program;
  assert.ok(program);
  assert.deepEqual(program.getRootFileNames().map(file => path.basename(file)).sort(), ["consumer.ts", "subject.ts"]);
  original.symbols.resolve([target[1]], candidates);
  assert.equal(original.symbols.programs.values().next().value?.program, program);
  const cached = run(true);
  assert.deepEqual(cached.modules, original.modules);
  assert.deepEqual(cached.graph, original.graph);
  assert.equal(cached.symbols.programs.size, 0);
  assert.ok(cached.graph.edges.some(edge => edge.from === "consumer.ts#useItem" && edge.to === target[0]));

  // The compiler follows this ignored declaration through the import. The
  // claimed file inventory stays unchanged, but its symbol result must change.
  write("bridge.d.ts", 'export { second as selected } from "./subject.js";\n');
  const edited = run();
  assert.ok(edited.symbols.programs.size);
  assert.ok(edited.graph.edges.some(edge => edge.from === "consumer.ts#useItem" && edge.to === target[1]));
  assert.ok(!edited.graph.edges.some(edge => edge.from === "consumer.ts#useItem" && edge.to === target[0]));

  rmSync(path.join(root, "bridge.d.ts"));
  const missing = run();
  assert.ok(missing.modules.unverified.some(site => site.reason === 'unresolved import "./bridge.js"'));
  write("bridge.d.ts", 'export { first as selected } from "./subject.js";\n');
  const restored = run();
  assert.ok(!restored.modules.unverified.some(site => site.reason === 'unresolved import "./bridge.js"'));
  assert.ok(restored.graph.edges.some(edge => edge.to === target[0]));
});
