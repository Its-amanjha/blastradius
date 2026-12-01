import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run, runCommand } from "../../../dist/core/proc.js";
import { GraphStore } from "../../../dist/core/graph.js";
import { rankAffected } from "../../../dist/core/risk.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const fixtures = fileURLToPath(new URL("../../fixtures/", import.meta.url));

function git(root, ...args) {
  const result = runCommand("git", args, { cwd: root, timeoutMs: 120000 });
  assert.ok(result.ok, `${args.join(" ")}: ${result.stderr || result.stdout || result.error}`);
}

function filesUnder(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".blastradius") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(full, out);
    else out.push(full);
  }
  return out;
}

function fixture(t, name) {
  const root = mkdtempSync(path.join(os.tmpdir(), `br determinism ${name} `));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  cpSync(path.join(fixtures, name), root, { recursive: true });
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "fixture");
  const key = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const change = key.scenarios[0].change;
  const target = path.join(root, change.file);
  const source = readFileSync(target, "utf8");
  const suffix = change.file.endsWith(".py") ? "\n# probe\n" : "\n// probe\n";
  writeFileSync(target, source + suffix);
  return root;
}

function br(root, ...args) {
  return run(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 180000 });
}

function withoutTiming(text) {
  return text.replace(/"ms":\s*\d+/g, '"ms": 0');
}

for (const name of ["ts-basic", "py-basic", "go-basic"]) {
  test(`${name}: cold and warm JSON are byte-identical apart from timing`, (t) => {
    const root = fixture(t, name);
    const cold = br(root, "changed", "--json");
    assert.equal(cold.status, 0, cold.stderr);
    const warm = br(root, "changed", "--json");
    assert.equal(warm.status, 0, warm.stderr);
    const touched = br(root, "changed", "--json");
    assert.equal(touched.status, 0, touched.stderr);
    assert.equal(withoutTiming(cold.stdout), withoutTiming(warm.stdout));
    assert.equal(withoutTiming(warm.stdout), withoutTiming(touched.stdout));
    const report = JSON.parse(cold.stdout);
    assert.ok(!report.source.root.includes("\\"), "source.root must be posix");
    for (const list of ["changedFiles", "changed", "affected", "tests", "unverified"]) {
      for (const item of report[list]) {
        const text = JSON.stringify(item);
        assert.ok(!text.includes("\\"), `${list}: ${text}`);
      }
    }
  });
}

test("affected ordering breaks ties by file, line and symbol using code points", () => {
  const files = ["a.ts", "b.ts", "ä.ts", "中.ts"];
  const nodes = files.flatMap((file) => [
    { id: file, kind: "file", name: path.posix.basename(file), language: "x", file, line: 1, granularity: "file" },
    { id: `${file}#same`, kind: "function", name: "same", language: "x", file, line: 1, granularity: "symbol" },
    { id: `${file}#later`, kind: "function", name: "later", language: "x", file, line: 2, granularity: "symbol" },
  ]);
  const store = new GraphStore();
  for (const node of nodes) store.addNode(node);
  const edge = { from: "a.ts", to: "changed.ts", kind: "calls", confidence: "resolved", file: "a.ts", line: 1 };
  const reached = nodes.filter((node) => node.id.includes("#")).map((node) => ({
    id: node.id,
    parent: "changed.ts",
    distance: 1,
    confidence: "resolved",
    edge,
  }));
  const { affected } = rankAffected({ store, changed: [], reached, isTestNode: () => false });
  const ids = affected.map((entry) => entry.id);
  assert.deepEqual(ids, [
    "a.ts#same", "a.ts#later",
    "b.ts#same", "b.ts#later",
    "ä.ts#same", "ä.ts#later",
    "中.ts#same", "中.ts#later",
  ]);
});
