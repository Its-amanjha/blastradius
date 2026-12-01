import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const generator = fileURLToPath(new URL("../../fixtures/robust-map-scale/generate.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));

test("map retains completed results and says how many files it skipped when limited", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br-scale-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (script, args, env = process.env) => spawnSync(process.execPath, [script, ...args],
    { cwd: root, encoding: "utf8", env, timeout: 25_000 });
  const generated = run(generator, ["30"]);
  assert.equal(generated.status, 0, generated.stderr);
  const limited = run(cli, ["map", "--json"], { ...process.env, BLASTRADIUS_MAX_FILES: "8" });
  assert.equal(limited.status, 0, limited.error?.message ?? limited.stderr);
  assert.equal(limited.stderr, "");
  const graph = JSON.parse(limited.stdout);
  assert.equal(graph.warnings.length, 1);
  assert.match(graph.warnings[0], /^Partial analysis \(file limit\): 22 files were not analysed, so dependents may be missing\./);
  assert.match(graph.warnings[0], /, and 12 more\.$/, "the warning names 10 files and counts the rest");
  const skipped = new Set([...graph.warnings[0].matchAll(/"(src\/m\d+\.ts)"/g)].map(([, file]) => file));
  const completed = new Set(graph.nodes.map(node => node.file));
  assert.equal(skipped.size, 10);
  assert.equal(completed.size, 8);
  assert.equal([...completed].filter(file => skipped.has(file)).length, 0);
  assert.ok(graph.nodes.some(node => node.id === "src/m0.ts#f0"));
  const complete = run(cli, ["map", "--json"]);
  assert.equal(complete.status, 0, complete.error?.message ?? complete.stderr);
  assert.deepEqual(JSON.parse(complete.stdout).warnings, []);
  assert.ok(JSON.parse(complete.stdout).nodes.some(node => node.id === "src/m29.ts#f29"));
});

test("a forced map deadline returns JSON and reports skipped work", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br-deadline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const generated = spawnSync(process.execPath, [generator, "30"], {
    cwd: root, encoding: "utf8", timeout: 25_000,
  });
  assert.equal(generated.status, 0, generated.error?.message ?? generated.stderr);
  const result = spawnSync(process.execPath, [cli, "map", "--json"], {
    cwd: root, encoding: "utf8", timeout: 25_000,
    env: { ...process.env, BLASTRADIUS_BUDGET_MS: "1" },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.ok(report.warnings.some(warning =>
    /^Partial analysis \(time limit\): [1-9]\d* files were not analysed/.test(warning)));
});
