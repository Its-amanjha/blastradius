import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { analyze } from "../../../dist/core/analyze.js";
import { runCommand } from "../../../dist/core/proc.js";

test("analyze supplies old text, follows depth-limited import candidates, and resolves one frontier at a time", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br hop test "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const git = (...args) => {
    const result = runCommand("git", args, { cwd: root });
    assert.ok(result.ok, result.stderr || result.error);
  };
  for (const name of ["subject", "direct", "route", "unrelated"]) {
    writeFileSync(path.join(root, name + ".demo"), name + "\n");
  }
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  writeFileSync(path.join(root, "subject.demo"), "updated\n");

  const calls = [];
  const edge = (from, to, file, kind) => ({ from, to, kind, file, line: 1, confidence: "resolved" });
  const moduleNode = file => ({ id: file, file, name: file, language: "demo", kind: "file",
    line: 1, granularity: "file" });
  const symbolNode = (name, kind = "function") => ({
    ...moduleNode(name + ".demo"), id: name + ".demo#" + name, name, kind, granularity: "symbol",
  });
  const changed = { id: "subject.demo#subject", file: "subject.demo", line: 1, symbol: "subject",
    language: "demo", kind: "function", changeType: "body", exported: true, hunks: [[1, 1]] };
  const adapter = {
    id: "demo",
    claims: file => file.endsWith(".demo"),
    async capabilities() { return { available: true, degradedReason: null }; },
    async changedSymbols(diffs) {
      assert.equal(diffs[0].oldText, "subject\n");
      return [changed];
    },
    async moduleGraph(files) {
      assert.equal(files.length, 4);
      return { nodes: files.map(file => moduleNode(file.path)), edges: [
        edge("direct.demo", "subject.demo", "direct.demo", "imports"),
        edge("route.demo", "direct.demo", "route.demo", "imports"),
      ], unverified: [
        { file: "direct.demo", line: 1, language: "demo", reason: "ambiguous" },
        { file: "unrelated.demo", line: 1, language: "demo", reason: "irrelevant" },
      ] };
    },
    async resolveUses(targets, candidates, ctx) {
      assert.equal(ctx.runnerGateOpen, false);
      assert.deepEqual(candidates.map(file => file.path), ["direct.demo", "route.demo", "subject.demo"]);
      calls.push(targets);
      const nodes = [symbolNode("subject"), symbolNode("direct"), symbolNode("route", "route")];
      const edges = [
        edge(nodes[1].id, nodes[0].id, "direct.demo", "calls"),
        edge(nodes[2].id, nodes[1].id, "route.demo", "calls"),
      ];
      return { nodes, edges: edges.filter(item => targets.includes(item.to)), unverified: [] };
    },
    async testSelector() { return { isTestFile: () => false }; },
  };
  const report = await analyze({ root, mode: { kind: "changed", ref: "HEAD" },
    runnerGateOpen: false, maxDepth: 2 }, [adapter]);
  assert.deepEqual(calls, [["subject.demo#subject"], ["direct.demo#direct"]]);
  assert.deepEqual(report.affected.map(item => [item.id, item.distance, item.risk]),
    [["direct.demo#direct", 1, "high"], ["route.demo#route", 2, "high"]]);
  assert.deepEqual(report.unverified.map(item => item.file), ["direct.demo"]);
});
