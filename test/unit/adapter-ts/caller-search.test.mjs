import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRuntime } from "../../../dist/adapters/typescript/runtime.js";

test("large caller search walks aliases and checks only relevant identifiers", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br-caller-search-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = [];
  const put = (file, text) => {
    const abs = path.join(root, file);
    writeFileSync(abs, text);
    files.push({ path: file, abs, hash: createHash("sha1").update(text).digest("hex") });
  };
  put("subject.ts", "export function subject() { return 2; }\nexport default subject;\n");
  put("barrel.ts", "export { subject as publicName } from './subject';\n");
  put("caller.ts", "import { publicName as local } from './barrel';\nexport function caller() { return local(); }\n");
  put("default-barrel.ts", "export { default } from './subject';\n");
  put("default-caller.ts", "import alias from './default-barrel';\nexport function consumer() { return alias(); }\n");
  put("namespace-barrel.ts", "export * as ns from './subject';\n");
  put("namespace-caller.ts", "import { ns as bundle } from './namespace-barrel';\nexport function namespaceCaller() { return bundle.subject(); }\n");
  put("namespace-default.ts", "import * as bundle from './subject';\nexport function namespaceDefault() { return bundle.default(); }\n");
  put("local-export.ts", "import { subject as retained } from './subject';\nexport { retained };\n");
  put("local-export-caller.ts", "import { retained as kept } from './local-export';\nexport function exportCaller() { return kept(); }\n");
  put("second.ts", "import { caller as again } from './caller';\nexport function second() { return again(); }\n");
  put("second-default.ts", "import { consumer } from './default-caller';\nexport function follow() { return consumer(); }\n");
  put("method-subject.ts", "export class MethodTarget { use() { return 3; } }\n");
  put("second-method.ts", "import { MethodTarget } from './method-subject';\nexport function followMethod() { return new MethodTarget().use(); }\n");
  put("unlinked.ts", "export function dangling() {\n  // This call has no import.\n  subject();\n}\n");
  put("unlinked-method.ts", "export function dangling() { return use(); }\n");
  for (let index = 0; index < 4000; index++) {
    put(`unrelated-${index}.ts`, "import './subject';\nexport const unrelated = { key: 1 };\n");
  }
  const warnings = [];
  const runtime = createRuntime({ root, cacheDir: path.join(root, ".blastradius"),
    runnerGateOpen: false, largeCallerSearch: true, warn: message => warnings.push(message) });
  runtime.analysis.moduleGraph(files);
  const first = await runtime.symbols.resolve(["subject.ts#subject"], files);
  assert.deepEqual(first.edges.map(edge => [edge.from, edge.to, edge.confidence]),
    [["caller.ts#caller", "subject.ts#subject", "resolved"],
      ["default-caller.ts#consumer", "subject.ts#subject", "resolved"],
      ["local-export-caller.ts#exportCaller", "subject.ts#subject", "resolved"],
      ["namespace-caller.ts#namespaceCaller", "subject.ts#subject", "resolved"],
      ["namespace-default.ts#namespaceDefault", "subject.ts#subject", "resolved"],
      ["unlinked.ts#dangling", "subject.ts#subject", "name-match"]]);
  const second = await runtime.symbols.resolve(["caller.ts#caller", "default-caller.ts#consumer", "method-subject.ts#MethodTarget.use"], files);
  assert.deepEqual(second.edges.map(edge => [edge.from, edge.to, edge.confidence]),
    [["method-subject.ts#MethodTarget", "method-subject.ts#MethodTarget.use", "inferred"],
      ["second-default.ts#follow", "default-caller.ts#consumer", "resolved"],
      ["second-method.ts#followMethod", "method-subject.ts#MethodTarget.use", "resolved"],
      ["second.ts#second", "caller.ts#caller", "resolved"]]);
  assert.ok(runtime.symbols.checkedIdentifiers < 30, String(runtime.symbols.checkedIdentifiers));
  t.diagnostic("Checker lookups across both hops: " + runtime.symbols.checkedIdentifiers);
  assert.deepEqual(warnings, []);
});

test("Node internal CommonJS imports resolve to the declaration that owns the export", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br-internal-import-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(path.join(root, "lib/internal/bootstrap"), { recursive: true });
  const files = Object.entries({
    "lib/internal/bootstrap/node.js": "",
    "lib/internal/util.js": "function work() { return 1; }\nmodule.exports = { work };\n",
    "lib/caller.js": 'const { work } = require("internal/util");\nfunction caller() { return work(); }\n',
  }).map(([file, text]) => {
    const abs = path.join(root, file);
    writeFileSync(abs, text);
    return { path: file, abs, hash: createHash("sha1").update(text).digest("hex") };
  });
  const runtime = createRuntime({ root, cacheDir: path.join(root, ".blastradius"),
    runnerGateOpen: false, warn() {} });
  runtime.analysis.moduleGraph(files);
  const graph = await runtime.symbols.resolve(["lib/internal/util.js#work"], files);
  assert.ok(graph.edges.some(edge => edge.from === "lib/caller.js#caller" &&
    edge.to === "lib/internal/util.js#work" && edge.confidence === "resolved"));
});
