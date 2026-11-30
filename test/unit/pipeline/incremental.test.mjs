import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Cache } from "../../../dist/core/cache.js";
import { hashFile } from "../../../dist/core/discover.js";
import { listSourceKey } from "../../../dist/adapters/go/list.js";

test("the adapter registry can claim files without loading TypeScript metadata", async () => {
  const module = createRequire(import.meta.url)("node:module");
  const load = module._load;
  const requests = [];
  module._load = function (request, ...args) {
    if (request === "typescript" || request.startsWith("typescript/")) requests.push(request);
    return load.call(this, request, ...args);
  };
  try {
    const { adapters } = await import("../../../dist/registry.js");
    assert.equal(adapters.find(adapter => adapter.claims("app.py"))?.id, "python");
    assert.deepEqual(requests, []);
  } finally {
    module._load = load;
  }
});

test("Go inventory keys retain comments and imports before a declaration", () => {
  const prefix = '/*\nfunc hidden()\n*/\npackage demo\nimport (\n "fmt"\n)\n';
  assert.equal(listSourceKey(prefix + "func f() { println(1) }"),
    listSourceKey(prefix + "func f() { println(2) }"));
  assert.notEqual(listSourceKey(prefix + "func f() {}"),
    listSourceKey(prefix.replace('"fmt"', '"io"') + "func f() {}"));
  assert.notEqual(listSourceKey(prefix + "var f int"),
    listSourceKey(prefix + "//go:embed extra.txt\nvar f int"));
  const prose = " // A comment mentioning //go:embed is not a directive.\n";
  assert.equal(listSourceKey(prefix + "func f() { println(1) }\n" + prose),
    listSourceKey(prefix + "func f() { println(2) }\n" + prose));
});

test("a TypeScript body edit reuses imports and refreshes changed references", async t => {
  const { typescriptAdapter } = await import("../../../dist/adapters/typescript/index.js");
  const { extractFacts } = await import("../../../dist/adapters/typescript/modules.js");
  const root = mkdtempSync(path.join(os.tmpdir(), "br incremental "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, ".blastradius");
  const write = (file, source) => writeFileSync(path.join(root, file), source);
  write("target.ts", "export function first() {}\nexport function second() {}\n");
  const source = name => `import { first, second } from "./target.js";\nexport function caller() {\n  return ${name}();\n}\n`;
  const context = () => ({ root, cacheDir, cache: Cache.load(cacheDir), runnerGateOpen: false, warn() {} });
  const targets = ["target.ts#first", "target.ts#second"];
  const run = async name => {
    write("caller.ts", source(name));
    const files = ["caller.ts", "target.ts"].map(file => {
      const abs = path.join(root, file);
      return { path: file, abs, hash: hashFile(abs) };
    });
    const ctx = context();
    const modules = await typescriptAdapter.moduleGraph(files, ctx);
    const symbols = await typescriptAdapter.resolveUses(targets, files, ctx);
    ctx.cache.save();
    return { modules, symbols };
  };
  const before = await run("first");
  const after = await run("second");
  assert.deepEqual(after.modules, before.modules);
  assert.ok(before.symbols.edges.some(edge => edge.from === "caller.ts#caller" && edge.to === targets[0]));
  assert.ok(after.symbols.edges.some(edge => edge.from === "caller.ts#caller" && edge.to === targets[1]));
  assert.ok(!after.symbols.edges.some(edge => edge.from === "caller.ts#caller" && edge.to === targets[0]));
  assert.equal(extractFacts("caller.ts", source("first")).semanticHash,
    extractFacts("caller.ts", source("first").replace("return first();", "return first(); // plain note")).semanticHash);
  assert.notEqual(extractFacts("caller.ts", source("first")).semanticHash,
    extractFacts("caller.ts", source("first").replace("return first();", "return first(); // @ts-ignore")).semanticHash);
  const key = text => extractFacts("caller.ts", text).semanticHash;
  assert.equal(key("run(total + 1);"), key("run(total + 2);"));
  assert.notEqual(key("run(1);"), key("run(2);"));
});
