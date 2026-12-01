/**
 * `br map` and `br changed` on the two Go layouts that used to answer "nothing" with
 * a warning that blamed the toolchain: a tree with no root `go.mod` (docker/cli) and a
 * `go.work` workspace (pulumi). The answer keys are the fixtures' `expected.json`.
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { run, runCommand } from "../../../dist/core/proc.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const schema = JSON.parse(readFileSync(new URL("../../../schema/report.schema.json", import.meta.url), "utf8"));
const validate = new Ajv2020().compile(schema);
// The degraded CI job points BLASTRADIUS_GO at a missing path; these layouts need the compiler.
const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";

function git(root, ...args) {
  const result = runCommand("git", args, { cwd: root });
  assert.ok(result.ok, result.stderr || result.error);
}

function br(root, ...args) {
  return run(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 180000 });
}

function jsonResult(result, { schemaCheck = true } = {}) {
  assert.equal(result.status, 0, result.stderr || result.error);
  const parsed = JSON.parse(result.stdout);
  if (schemaCheck) assert.ok(validate(parsed), JSON.stringify(validate.errors));
  return parsed;
}

/** A throwaway git copy of one fixture, with its answer key. */
function fixture(t, name) {
  const root = mkdtempSync(path.join(os.tmpdir(), `br layout ${name} `));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(path.resolve("test/fixtures", name), root, { recursive: true });
  const key = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  return { root, key };
}

/** Edit the scenario's file so exactly its named symbol changes. */
function edit(root, scenario) {
  const file = path.join(root, ...scenario.change.file.split("/"));
  const source = readFileSync(file, "utf8");
  const changed = source.replace("return 1", "return 2");
  assert.notEqual(changed, source, `the fixture's ${scenario.change.file} must contain "return 1"`);
  writeFileSync(file, changed);
}

const edgeKey = (edge) => `${edge.from} ${edge.kind} ${edge.to} ${edge.confidence}`;

for (const name of ["robust-go-nomodule", "robust-go-workspace"]) {
  test(`${name}: br map links what expected.json lists and warns only when it must`, { skip: goSkip }, t => {
    const { root, key } = fixture(t, name);
    const mapped = jsonResult(br(root, "map", "--json"), { schemaCheck: false });
    const got = mapped.edges.map(edgeKey).sort();
    assert.deepEqual(got, key.edges.map(edgeKey).sort());
    for (const node of key.nodes) assert.ok(mapped.nodes.some((have) => have.id === node.id), `missing node ${node.id}`);
    for (const want of key.warnings ?? []) {
      assert.ok(mapped.warnings.some((line) => line.includes(want)), JSON.stringify(mapped.warnings));
    }
    // A missing module is explained as a layout problem, never as a missing toolchain.
    assert.ok(!mapped.warnings.some((line) => /unavailable/.test(line)), JSON.stringify(mapped.warnings));
    t.diagnostic(`${name} map: ${mapped.nodes.length} nodes, ${mapped.edges.length} links, warnings ${JSON.stringify(mapped.warnings)}`);
  });

  test(`${name}: br changed reaches the dependents in expected.json`, { skip: goSkip }, t => {
    const { root, key } = fixture(t, name);
    const scenario = key.scenarios[0];
    edit(root, scenario);
    const report = jsonResult(br(root, "changed", "--json"));
    assert.deepEqual(report.changedFiles, [scenario.change.file]);
    assert.deepEqual(report.changed.map((node) => node.id), scenario.changed ?? []);
    // `reportedAffected` is what the tool prints; `affected` is what its own graph implies.
    // A tree with no `go.mod` cannot name the changed declaration, so the two differ there.
    const affected = scenario.reportedAffected ?? scenario.affected;
    assert.deepEqual(
      report.affected.map(({ id, distance, risk }) => [id, distance, risk]).sort(),
      affected.map(({ id, distance, risk }) => [id, distance, risk]).sort(),
    );
    for (const want of scenario.warnings ?? []) {
      assert.ok(report.warnings.some((line) => line.includes(want)), JSON.stringify(report.warnings));
    }
    assert.ok(!report.warnings.some((line) => /unavailable/.test(line)), JSON.stringify(report.warnings));
    t.diagnostic(`${name} changed: ${JSON.stringify(report.affected.map((node) => node.id))} ${JSON.stringify(report.warnings)}`);
  });
}

test("robust-go-workspace: br doctor names the modules from go.work", t => {
  const { root } = fixture(t, "robust-go-workspace");
  const out = br(root, "doctor");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /2 modules from go\.work/);
  assert.match(out.stdout, /moda \(example\.com\/moda\)/);
  assert.match(out.stdout, /modb \(example\.com\/modb\)/);
});

test("robust-go-nomodule: br doctor says no go.mod was found instead of blaming Go", t => {
  const { root } = fixture(t, "robust-go-nomodule");
  const out = br(root, "doctor");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /go modules\s+none found/);
  assert.match(out.stdout, /matched by directory name/);
});
