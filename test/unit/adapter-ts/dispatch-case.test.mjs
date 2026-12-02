import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { literalTokenReader } from "../../../dist/adapters/typescript/dispatch-case.js";
import { createRuntime } from "../../../dist/adapters/typescript/runtime.js";

test("the recognized tokenizer preserves exact repeated, ordinal and quoted tokens", () => {
  const read = literalTokenReader(String.raw`/[My]o|(\w)\1*|''|'(''|[^'])+('|$)|./g`);
  assert.deepEqual(read("yyyy年MMM' M 'ddMo"), ["yyyy", "年", "MMM", "' M '", "dd", "Mo"]);
  assert.equal(literalTokenReader("/.+/g"), undefined);
});

const original = `import { Base } from './base';
export class Handler extends Base {
  work(token: string) {
    switch (token) {
      case 'a':
        return 1;
      default:
        return 2;
    }
  }
}
`;
const edited = original.replace("return 1", "return 3");
const dispatch = String.raw`import { table } from './registry';
export function dispatch(input: string) {
  const tokens = input.match(/(\w)\1*|./g)!;
  for (let token of tokens) {
    const key = token[0];
    const handler = table[key];
    if (handler) handler.run(token);
  }
}
`;
const testCall = args => "import { dispatch } from './dispatch'; dispatch(" + args + ");";

async function selected(t, replacement = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "br-dispatch-case-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = Object.entries({
    "base.ts": "export abstract class Base { abstract work(token: string): number; run(token: string) { return this.work(token); } }",
    "handler.ts": edited,
    "registry.ts": "import { Base } from './base'; import { Handler } from './handler'; export const table: Record<string, Base> = { a: new Handler() };",
    "dispatch.ts": dispatch,
    "different.test.ts": testCall("'aaa'"),
    "matching.test.ts": testCall("'a'"),
    "unknown.test.ts": testCall("process.env.TOKEN as string"),
    ...replacement,
  }).map(([file, source]) => {
    const abs = path.join(root, file);
    writeFileSync(abs, source);
    return { path: file, abs, hash: createHash("sha1").update(source).digest("hex") };
  });
  const ctx = { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn() {},
    diffs: [{ file: "handler.ts", status: "modified", oldText: original,
      hunks: [{ oldStart: 6, oldLines: 1, newStart: 6, newLines: 1 }] }] };
  const runtime = createRuntime(ctx);
  runtime.analysis.moduleGraph(files);
  const graph = await runtime.symbols.resolve(["dispatch.ts#dispatch"], files, {
    id: "handler.ts#Handler.work", file: "handler.ts", symbol: "work", kind: "method", language: "typescript",
    line: 3, exported: false, changeType: "body", hunks: [[6, 6]],
  });
  return graph.edges.filter(edge => edge.kind === "tests").map(edge => edge.from);
}

test("an inherited forwarding method retains matching and unknown tokens", async t => {
  assert.deepEqual(await selected(t), ["matching.test.ts", "unknown.test.ts"]);
});

test("replacing a token before forwarding keeps the original conservative test", async t => {
  assert.deepEqual(await selected(t, {
    "base.ts": "export abstract class Base { abstract work(token: string): number; run(token: string) { token = 'a'; return this.work(token); } }",
  }), ["different.test.ts", "matching.test.ts", "unknown.test.ts"]);
});

test("a changed case label in the comparison source keeps the test", async t => {
  assert.deepEqual(await selected(t, {
    "handler.ts": edited.replace("case 'a'", "case 'aaa'"),
  }), ["different.test.ts", "matching.test.ts", "unknown.test.ts"]);
});
