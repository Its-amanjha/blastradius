import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createGoAdapter } from "../../../dist/adapters/go/index.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";

test("external tests that alone import a package are scanned for symbol references",
  { skip: !resolveGo().toolchain }, async t => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "br-go-test-imports ")));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const texts = {
      "go.mod": "module example.test/testimports\n\ngo 1.21\n",
      "root.go": "package root\n",
      "logic/logic.go": "package logic\nfunc Work() {}\nfunc Unused() {}\n",
      "root_test.go": 'package root_test\nimport ("testing"; "example.test/testimports/logic")\nfunc TestWork(t *testing.T) { logic.Work() }\n',
    };
    const files = Object.entries(texts).map(([relative, text]) => {
      const abs = path.join(root, relative);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, text);
      return { path: relative, abs, hash: text };
    });
    const cacheDir = path.join(root, ".blastradius");
    const ctx = { root, cacheDir, runnerGateOpen: false, warn() {} };
    const adapter = createGoAdapter(process.env, { cacheDir });
    const modules = await adapter.moduleGraph(files, ctx);
    assert.ok(!modules.edges.some(edge => edge.from === "pkg:." && edge.to === "pkg:logic"));
    const graph = await adapter.resolveUses(["logic/logic.go#Work"], files.filter(file => file.path.startsWith("logic/")), ctx);
    assert.ok(graph.edges.some(edge => edge.from === "root_test.go#TestWork" &&
      edge.to === "logic/logic.go#Work" && edge.confidence === "resolved"));
    assert.ok(!graph.edges.some(edge => edge.from === "root_test.go#TestWork" && edge.to === "logic/logic.go#Unused"));
  });
