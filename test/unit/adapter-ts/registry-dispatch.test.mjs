import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRuntime } from "../../../dist/adapters/typescript/runtime.js";

const sources = {
  "base.ts": "export abstract class Handler { run() { this.apply(); } abstract apply(): void; }",
  "first.ts": "import { Handler } from './base'; export class First extends Handler { apply() {} }",
  "derived.ts": "import { First } from './first'; export class Derived extends First {}",
  "second.ts": "import { Handler } from './base'; export class Second extends Handler { apply() {} }",
  "registry.ts": `
    import { Handler } from './base';
    import { First } from './first';
    import { Derived } from './derived';
    import { Second } from './second';
    export const handlers: Record<string, Handler> = { a: new First(), d: new Derived(), b: new Second() };
  `,
  "dispatch.ts": `
    import { handlers } from './registry';
    const expansions = { L: () => 'a' };
    export function dispatch(format: string) {
      const tokens = format.match(/./g)!.map(part => {
        const key = part[0];
        if (key in expansions) return expansions[key]();
        return part;
      }).join('').match(/./g)!;
      for (let token of tokens) {
        const key = token[0];
        const handler = handlers[key];
        if (handler) handler.run();
        token = 'a';
      }
    }
  `,
};

async function uses(t, additionalSources, changed = "first.ts#First.apply") {
  const root = mkdtempSync(path.join(os.tmpdir(), "br-registry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = Object.entries({ ...sources, ...additionalSources }).map(([file, text]) => {
    const abs = path.join(root, file);
    writeFileSync(abs, text);
    return { path: file, abs, hash: createHash("sha1").update(text).digest("hex") };
  });
  const runtime = createRuntime({ root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false, warn() {} });
  runtime.analysis.moduleGraph(files);
  const graph = await runtime.symbols.resolve(["dispatch.ts#dispatch"], files, changed && {
    id: changed, file: "first.ts", symbol: "apply", line: 1, language: "typescript",
    kind: "method", changeType: "body", exported: false, hunks: [[1, 1]],
  });
  return graph.edges.filter(edge => edge.kind === "tests").map(edge => edge.from);
}

const importDispatch = "import { dispatch } from './dispatch'; ";

test("literal arguments exclude only registry entries that cannot run", async t => {
  assert.deepEqual(await uses(t, {
    "other.test.ts": importDispatch + "dispatch('bbb');",
    "same.test.ts": importDispatch + "dispatch('aaa');",
    "inherited.test.ts": importDispatch + "dispatch('d');",
    "expanded.test.ts": importDispatch + "dispatch('L');",
    "dynamic.test.ts": importDispatch + "dispatch(process.env.FORMAT ?? 'b');",
    "mixed.test.ts": importDispatch + "dispatch('b'); dispatch('a');",
    "reference.test.ts": importDispatch + "const holder = { dispatch };",
    "reexport.test.ts": importDispatch + "dispatch('b'); export { dispatch };",
  }), ["dynamic.test.ts", "expanded.test.ts", "inherited.test.ts", "mixed.test.ts", "reexport.test.ts", "reference.test.ts", "same.test.ts"]);
});

test("a registry that can be changed elsewhere retains the test selection", async t => {
  assert.deepEqual(await uses(t, {
    "mutator.ts": "import { handlers } from './registry'; handlers.b = handlers.a;",
    "other.test.ts": importDispatch + "import './mutator'; dispatch('b');",
  }), ["other.test.ts"]);
});

test("registry exclusion is scoped to the active method body change", async t => {
  assert.deepEqual(await uses(t, {
    "other.test.ts": importDispatch + "dispatch('b');",
  }, null), ["other.test.ts"]);
});

test("a constructor that can call the changed method retains unrelated keys", async t => {
  assert.deepEqual(await uses(t, {
    "first.ts": "import { Handler } from './base'; export class First extends Handler { constructor() { super(); this.apply(); } apply() {} }",
    "other.test.ts": importDispatch + "dispatch('b');",
  }), ["other.test.ts"]);
});

test("an assignment before the lookup retains unrelated keys", async t => {
  assert.deepEqual(await uses(t, {
    "dispatch.ts": sources["dispatch.ts"].replace("const key = token[0];", "token = 'a'; const key = token[0];"),
    "other.test.ts": importDispatch + "dispatch('b');",
  }), ["other.test.ts"]);
});

test("an escaped token collection retains unrelated keys", async t => {
  assert.deepEqual(await uses(t, {
    "dispatch.ts": sources["dispatch.ts"].replace("for (let token of tokens)", "tokens.push('a'); for (let token of tokens)"),
    "other.test.ts": importDispatch + "dispatch('b');",
  }), ["other.test.ts"]);
});

test("a writable expansion table retains tests with the newly expanded key", async t => {
  assert.deepEqual(await uses(t, {
    "dispatch.ts": sources["dispatch.ts"].replace("const expansions = { L: () => 'a' };",
      "const expansions = { L: () => 'a' }; Object.assign(expansions, { b: () => 'a' });"),
    "other.test.ts": importDispatch + "dispatch('b');",
  }), ["other.test.ts"]);
});
