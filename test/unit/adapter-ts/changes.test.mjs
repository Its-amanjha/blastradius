import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { discover } from "../../../dist/core/discover.js";

function context(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "br adapter ts "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const warnings = [];
  return { root, cacheDir: path.join(root, ".blastradius"), warnings,
    runnerGateOpen: false, warn: message => warnings.push(message) };
}

test("changedSymbols attributes changes to declarations and files", async t => {
  const ctx = context(t);
  const functionCode = "export function total(x: number) {\n  return x + 1;\n}\n";
  const examples = [
    ["body", functionCode, functionCode.replace("+ 1", "+ 2"), "modified", 2, 1, 2, 1, "total", "function", "body"],
    ["signature", functionCode, functionCode.replace("x: number", "x: string"), "modified", 1, 1, 1, 1, "total", "function", "signature"],
    ["added", "", functionCode, "added", 0, 0, 1, 3, "total", "function", "added"],
    ["deleted", functionCode, "", "deleted", 1, 3, 0, 0, "total", "function", "removed"],
    ["module", "const total = 1;\n", "const total = 2;\n", "modified", 1, 1, 1, 1, "", "file", "body"],
    ["pure deletion", functionCode.replace("  return", "  console.log(x);\n  return"), functionCode,
      "modified", 2, 1, 1, 0, "total", "function", "body"],
    ["object constant", "export const locale = { code: 'en' };", "export const locale = { code: 'us' };",
      "modified", 1, 1, 1, 1, "locale", "variable", "body"],
    ["call result", "export let add = wrap(fn, 2);", "export let add = wrap(fn, 3);",
      "modified", 1, 1, 1, 1, "add", "variable", "body"],
    ["component", "export const Cart = () => <div />;\n", "export const Cart = () => <span />;\n",
      "modified", 1, 1, 1, 1, "Cart", "component", "body"],
    ["method", "export class Cart {\n  sum() { return 1; }\n}\n", "export class Cart {\n  sum() { return 2; }\n}\n",
      "modified", 2, 1, 2, 1, "Cart.sum", "method", "body"],
    ["nested", "function top() {\n  function inner() { return 1; }\n}\n",
      "function top() {\n  function inner() { return 2; }\n}\n", "modified", 2, 1, 2, 1, "top.inner", "function", "body"],
  ];
  for (const [label, oldText, text, status, oldStart, oldLines, newStart, newLines, symbol, kind, changeType] of examples) {
    await t.test(label, async () => {
      const file = "input.tsx";
      if (status !== "deleted") writeFileSync(path.join(ctx.root, file), text);
      const changes = await adapter.changedSymbols([{ file, oldText, status,
        hunks: [{ oldStart, oldLines, newStart, newLines }] }], ctx);
      assert.deepEqual(changes.map(node => [node.id, node.kind, node.changeType]),
        [[symbol ? file + "#" + symbol : file, kind, changeType]]);
    });
  }
});

test("application files and runner configs are analyzed without execution", async t => {
  const ctx = context(t);
  cpSync(path.resolve("test/unit/adapter-ts/fixtures/static-only"), ctx.root, { recursive: true });
  const files = discover(ctx.root, [adapter]).byAdapter.get(adapter.id);
  const graph = await adapter.moduleGraph(files, ctx);
  assert.ok(graph.edges.some(edge => edge.from === "index.mjs" && edge.to === "task.mjs"));
  const use = await adapter.resolveUses(["task.mjs#task"], files, ctx);
  assert.ok(use.edges.some(edge => edge.from === "index.mjs#launch" && edge.kind === "calls"));
  assert.equal(existsSync(path.join(ctx.root, "executed")), false);
});

test("symbol edges cover JSX, heritage, types and values", async t => {
  const ctx = context(t);
  writeFileSync(path.join(ctx.root, "subject.tsx"), [
    "export interface Named {}",
    "export class Parent {}",
    "export const Widget = () => <span />;",
    "export class Child extends Parent implements Named {}",
    "export const make = (callback: typeof Widget): Named => callback();",
    "export const View = () => <Widget />;",
    "export const save = () => make(Widget);",
  ].join("\n"));
  const files = discover(ctx.root, [adapter]).byAdapter.get(adapter.id);
  await adapter.moduleGraph(files, ctx);
  const graph = await adapter.resolveUses(["Parent", "Named", "Widget", "make"].map(name =>
    "subject.tsx#" + name), files, ctx);
  for (const [from, to, kind] of [
    ["Child", "Parent", "extends"], ["Child", "Named", "implements"],
    ["make", "Named", "references"], ["make", "Widget", "references"],
    ["View", "Widget", "renders"], ["save", "make", "calls"], ["save", "Widget", "references"],
  ]) {
    assert.ok(graph.edges.some(edge => edge.from === "subject.tsx#" + from &&
      edge.to === "subject.tsx#" + to && edge.kind === kind), JSON.stringify(graph.edges));
  }
});

test("package metadata and worker URLs supply entry points", async t => {
  const ctx = context(t);
  for (const [file, text] of Object.entries({
    "package.json": '{"exports":"./entry.js","bin":{"launch":"./cli.js"}}',
    "cli.js": "new Worker(new URL('./worker.ts', import.meta.url));",
    "worker.ts": "export function boot() {}",
    "entry.ts": 'export { work as run, retryLimit } from "./impl.js";',
    "impl.ts": "export function work() {}\nexport var retryLimit = 3;",
  })) writeFileSync(path.join(ctx.root, file), text);
  const files = discover(ctx.root, [adapter]).byAdapter.get(adapter.id);
  const modules = await adapter.moduleGraph(files, ctx);
  assert.ok(modules.nodes.some(node => node.id === "cli.js" && node.entry?.kind === "cli"));
  assert.ok(modules.nodes.some(node => node.id === "worker.ts" && node.entry?.kind === "worker" &&
    node.entry.file === "cli.js"));
  const graph = await adapter.resolveUses(["impl.ts#work", "impl.ts#retryLimit"], files, ctx);
  assert.ok(graph.nodes.some(node => node.id === "impl.ts#work" && node.entry?.kind === "public-api" &&
    node.entry.label === "run"));
  assert.ok(graph.nodes.some(node => node.id === "impl.ts#retryLimit" && node.kind === "variable" &&
    node.entry?.kind === "public-api" && node.entry.label === "retryLimit"));
});
