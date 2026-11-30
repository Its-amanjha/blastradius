import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Analysis } from "../../../dist/adapters/typescript/modules.js";
import { Symbols } from "../../../dist/adapters/typescript/symbols.js";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { discover } from "../../../dist/core/discover.js";

test("unchanged TypeScript analysis skips import resolution and Program creation", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br compiler cache "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const write = (file, text) => writeFileSync(path.join(root, file), text);
  write("subject.ts", "export function first() {}\nexport function second() {}\n");
  write("consumer.ts", 'import { selected } from "./bridge.js";\nexport function useItem() { selected(); }\n');
  write("unrelated.ts", "export function unrelated() {}\n");
  write("bridge.d.ts", 'export { first as selected } from "./subject.js";\n');
  const files = discover(root, [adapter]).byAdapter.get(adapter.id);
  const candidates = files.filter(file => file.path !== "unrelated.ts");
  const target = ["subject.ts#first", "subject.ts#second"];
  const run = async (warm = false) => {
    const analysis = new Analysis({ root, cacheDir: path.join(root, ".blastradius"),
      runnerGateOpen: false, warn() {} });
    if (warm) analysis.resolve = () => assert.fail("warm graph resolved an unchanged import");
    else await analysis.inputs.prefetchDirectories(root, files.map(file => file.abs));
    const modules = analysis.moduleGraph(files);
    const symbols = new Symbols(analysis);
    const graph = await symbols.resolve(target, candidates);
    return { modules, symbols, graph };
  };

  const original = await run();
  const indexed = original.symbols.projects.values().next().value;
  assert.ok(indexed);
  assert.deepEqual([...indexed.files.keys()].sort(), ["consumer.ts", "subject.ts"]);
  await original.symbols.resolve([target[1]], candidates);
  assert.equal(original.symbols.projects.values().next().value, indexed);
  const cached = await run(true);
  assert.deepEqual(cached.modules, original.modules);
  assert.deepEqual(cached.graph, original.graph);
  assert.equal(cached.symbols.projects.size, 0);
  assert.ok(cached.graph.edges.some(edge => edge.from === "consumer.ts#useItem" && edge.to === target[0]));

  // The compiler follows this ignored declaration through the import. The
  // claimed file inventory stays unchanged, but its symbol result must change.
  write("bridge.d.ts", 'export { second as selected } from "./subject.js";\n');
  const edited = await run();
  assert.ok(edited.symbols.projects.size);
  assert.ok(edited.graph.edges.some(edge => edge.from === "consumer.ts#useItem" && edge.to === target[1]));
  assert.ok(!edited.graph.edges.some(edge => edge.from === "consumer.ts#useItem" && edge.to === target[0]));

  rmSync(path.join(root, "bridge.d.ts"));
  const missing = await run();
  assert.ok(missing.modules.unverified.some(site => site.reason === 'unresolved import "./bridge.js"'));
  write("bridge.d.ts", 'export { first as selected } from "./subject.js";\n');
  const restored = await run();
  assert.ok(!restored.modules.unverified.some(site => site.reason === 'unresolved import "./bridge.js"'));
  assert.ok(restored.graph.edges.some(edge => edge.to === target[0]));
});

test("a script declaration stays visible across compiler batches", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br compiler batches "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  writeFileSync(path.join(root, "ambient.ts"), "function declaredGlobally() { return 1; }");
  for (let i = 0; i < 164; i++) {
    writeFileSync(path.join(root, `file${i}.ts`), `export const f${i} = () => ${i};`);
  }
  writeFileSync(path.join(root, "last.ts"), "export function consumer() { return declaredGlobally(); }");
  const refs = discover(root, [adapter]).byAdapter.get(adapter.id);
  const ctx = { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn() {} };
  const analysis = new Analysis(ctx);
  analysis.moduleGraph(refs);
  const symbols = new Symbols(analysis);
  const hostForBatch = symbols.compilerHost.bind(symbols);
  const parsed = [];
  symbols.compilerHost = (...args) => {
    const host = hostForBatch(...args);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (file, ...args) => {
      const source = getSourceFile(file, ...args);
      if (path.basename(file) === "ambient.ts") parsed.push(source);
      return source;
    };
    return host;
  };
  const graph = await symbols.resolve(["ambient.ts#declaredGlobally"], refs);
  assert.ok(parsed.length > 1);
  assert.ok(parsed.every(source => source && source === parsed[0]));
  assert.ok(graph.edges.some(edge => edge.from === "last.ts#consumer" &&
    edge.to === "ambient.ts#declaredGlobally" && edge.confidence === "resolved"));
});
