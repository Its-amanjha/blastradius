import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BarrelPlanner } from "../../../dist/adapters/typescript/barrels.js";
import { Analysis } from "../../../dist/adapters/typescript/modules.js";
import { Symbols } from "../../../dist/adapters/typescript/symbols.js";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { discover } from "../../../dist/core/discover.js";

test("wide named re-exports are projected and a namespace consumer sees the full barrel", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br wide barrel "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const write = (file, source) => writeFileSync(path.join(root, file), source);
  const declarations = Array.from({ length: 65 }, (_, i) => {
    const shared = i === 63 || i === 64 ? "export const shared = 1;\n" : "";
    write(`leaf${i}.ts`, `export function fn${i}() { return ${i}; }\n` + shared);
    return `export * from "./leaf${i}.js";\n`;
  }).join("");
  write("types.ts", "export interface Extra { value: number }");
  const barrel = declarations + 'export type * from "./types.js";\n';
  write("barrel.ts", barrel);
  write("named.ts", 'import { fn1 as selected } from "./barrel.js";\nexport function caller() { return selected(); }');
  write("namespace.ts", 'import * as bindings from "./barrel.js";\nexport function other() { return bindings.fn2(); }');
  write("common.cjs", 'const bindings = require("./barrel.js");\nbindings["fn3"]();');
  write("dynamic.ts", 'import * as bindings from "./barrel.js";\nObject.keys(bindings);');
  const refs = discover(root, [adapter]).byAdapter.get(adapter.id);
  const analysis = new Analysis({ root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn() {} });
  analysis.moduleGraph(refs);
  const planner = new BarrelPlanner(analysis);
  const projected = planner.project(new Set(["named.ts"])).get(planner.fsKey(path.join(root, "barrel.ts")));
  assert.ok(projected);
  assert.equal(projected.text.length, barrel.length);
  assert.match(projected.text, /export \* from "\.\/leaf1\.js"/);
  assert.match(projected.text, /export type \* from "\.\/types\.js"/);
  assert.doesNotMatch(projected.text, /leaf2\.js/);
  assert.match(projected.text, /leaf63\.js/);
  assert.match(projected.text, /leaf64\.js/);
  assert.deepEqual([...planner.project(new Set(["namespace.ts"])).values()][0].requested, new Set(["fn2"]));
  assert.deepEqual([...planner.project(new Set(["common.cjs"])).values()][0].requested, new Set(["fn3"]));
  assert.equal(planner.project(new Set(["dynamic.ts"])).size, 0);

  const symbols = new Symbols(analysis);
  const picked = await symbols.resolve(["leaf1.ts#fn1"], refs.filter(ref => ref.path === "named.ts"));
  assert.ok(picked.edges.some(edge => edge.from === "named.ts#caller" && edge.to === "leaf1.ts#fn1"));
  const together = await symbols.resolve(["leaf2.ts#fn2"], refs.filter(ref => /^(?:named|namespace|dynamic)\.ts$/.test(ref.path)));
  assert.ok(together.edges.some(edge => edge.from === "namespace.ts#other" && edge.to === "leaf2.ts#fn2"));
});
