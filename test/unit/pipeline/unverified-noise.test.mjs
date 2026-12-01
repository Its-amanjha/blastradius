/**
 * "Can't prove" must answer one question: where could this change reach that the analysis
 * could not follow? These tests pin the narrowing rule (a site is kept only inside a changed
 * or affected declaration, or when the adapter says the run reached what the site dispatches
 * to) and the Go regression fixture behind it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeGraph, filterUnverified } from "../../../dist/core/analyze.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";
import { runCommand } from "../../../dist/core/proc.js";

const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";

const node = (id, file, line, endLine, granularity = "symbol") => ({
  id, file, line, endLine, granularity, name: id.slice(id.indexOf("#") + 1), kind: "function", language: "demo",
});

function shapes(sites) {
  return sites.map((site) => [site.file, site.line ?? 0, site.reason]);
}

test("filterUnverified keeps a site only inside a changed or affected declaration", () => {
  const graph = {
    nodes: [node("a.demo#changed", "a.demo", 10, 20), node("b.demo#dependent", "b.demo", 5, 8),
      node("b.demo#other", "b.demo", 12, 30)],
    edges: [],
    unverified: [
      { file: "a.demo", line: 14, reason: "call via string key", language: "demo" },
      { file: "a.demo", line: 31, reason: "call via string key", language: "demo" },
      { file: "b.demo", line: 6, reason: "getattr", language: "demo" },
      { file: "b.demo", line: 20, reason: "getattr", language: "demo" },
      { file: "c.demo", reason: "plain script, no types", language: "demo" },
    ],
  };
  const report = { changedFiles: ["a.demo"], changed: [{ id: "a.demo#changed", file: "a.demo", line: 10 }],
    affected: [{ id: "b.demo#dependent", file: "b.demo", line: 5 }] };
  assert.deepEqual(shapes(filterUnverified(report, graph)), [
    ["a.demo", 14, "call via string key"],
    ["b.demo", 6, "getattr"],
  ]);
});

test("filterUnverified keeps whole-file sites for a whole-file change and drops them elsewhere", () => {
  const graph = {
    nodes: [{ id: "legacy.js", file: "legacy.js", line: 1, granularity: "file", name: "legacy.js", kind: "file", language: "demo" },
      node("kept.demo#run", "kept.demo", 1, 4)],
    edges: [],
    unverified: [
      { file: "legacy.js", reason: "plain JS, no types", language: "demo" },
      { file: "kept.demo", reason: "unresolved import", language: "demo" },
    ],
  };
  const report = { changedFiles: ["legacy.js"], changed: [{ id: "legacy.js", file: "legacy.js", line: 1 }],
    affected: [{ id: "kept.demo#run", file: "kept.demo", line: 1 }] };
  assert.deepEqual(shapes(filterUnverified(report, graph)), [
    ["legacy.js", 0, "plain JS, no types"],
    ["kept.demo", 0, "unresolved import"],
  ]);
});

test("filterUnverified keeps a dynamic site whose own dispatch evidence the run reached", () => {
  const graph = {
    nodes: [...["reached.demo#one", "unreached.demo#two"].map((id) => node(id, id.split("#")[0], 1, 3)),
      node("other.demo#caller", "other.demo", 1, 9), node("third.demo#caller", "third.demo", 1, 9)],
    edges: [],
    unverified: [
      { file: "other.demo", line: 4, reason: "interface method call", language: "demo", reaches: ["reached.demo#one"] },
      { file: "third.demo", line: 4, reason: "interface method call", language: "demo", reaches: ["unreached.demo#two"] },
    ],
  };
  const report = { changedFiles: ["reached.demo"], changed: [{ id: "reached.demo#one", file: "reached.demo", line: 1 }],
    affected: [] };
  assert.deepEqual(shapes(filterUnverified(report, graph)), [
    ["other.demo", 4, "interface method call"],
  ]);
});

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "br unverified noise "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(path.resolve("test/fixtures/go-regress-noise"), root, { recursive: true });
  const git = (...args) => {
    const result = runCommand("git", args, { cwd: root });
    assert.ok(result.ok, result.stderr || result.error);
  };
  git("init", "-q");
  appendFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  git("add", ".");
  git("-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  return root;
}

test("go-regress-noise: twenty unrelated interface calls drop out, the reachable one stays", { skip: goSkip },
  async (t) => {
    const root = fixture(t);
    const key = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
    const scenario = key.scenarios[0];
    const file = path.join(root, scenario.change.file);
    const source = readFileSync(file, "utf8");
    const changed = source.replace("total++", "total += 1");
    assert.notEqual(changed, source, "the scenario edit must apply");
    writeFileSync(file, changed);

    const { report, graph } = await analyzeGraph({
      root, mode: { kind: "changed", ref: "HEAD" }, runnerGateOpen: false,
    });
    // "go is not on PATH; using <path>" is informational (Go was found and used), not degradation.
    const degrading = report.warnings.filter((w) => !/not on PATH; using/.test(w));
    assert.deepEqual(degrading, [], "the fixture must analyse without degrading");
    assert.deepEqual(report.changed.map((item) => item.id), scenario.changed.map((item) => item.id));
    assert.deepEqual(report.affected.map((item) => [item.id, item.distance, item.risk]).sort(),
      scenario.affected.map((item) => [item.id, item.distance, item.risk]).sort());

    // The adapter still reports every interface call it cannot follow; the report narrows them.
    assert.equal(graph.unverified.length, key.unverified.length,
      `adapter sites: ${JSON.stringify(graph.unverified.map((item) => [item.file, item.line]))}`);
    const expected = scenario.unverified;
    assert.deepEqual(report.unverified.map((item) => [item.file, item.line]),
      expected.map((item) => [item.file, item.line]), `kept: ${JSON.stringify(report.unverified)}`);
    for (const want of expected) {
      const hit = report.unverified.find((item) => item.file === want.file && item.line === want.line);
      assert.ok(hit && hit.reason.toLowerCase().includes(want.reasonContains.toLowerCase()),
        `missing ${JSON.stringify(want)}`);
    }
  });
