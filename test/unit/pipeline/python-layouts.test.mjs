/**
 * Two layouts that used to give wrong answers silently, end to end through the CLI:
 *
 *   robust-py-star-import  — `from base import *` hid the base of a subclass
 *   robust-py-multi-root   — per-project `src/` roots and a bare name shared by two projects
 *
 * Both are checked in `changed` and `map` mode: what the report claims to reach, and what it
 * refuses to prove.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../../dist/core/proc.js";
import { resolvePython } from "../../../dist/adapters/python/toolchain.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const { toolchain, notes } = resolvePython();
const skip = toolchain ? false : `no usable python (${notes.join("; ")})`;

function git(root, ...args) {
  const result = run("git", args, { cwd: root });
  assert.ok(result.ok, result.stderr || result.error);
}

/** A scratch git checkout of one fixture, with the scenario edit applied when `edit` is given. */
function fixture(t, name, edit) {
  const root = mkdtempSync(path.join(os.tmpdir(), `br layouts ${name} `));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(path.resolve("test/fixtures", name), root, { recursive: true });
  git(root, "init", "-q");
  appendFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  if (!edit) return root;
  const file = path.join(root, ...edit.file.split("/"));
  const source = readFileSync(file, "utf8");
  const changed = source.replace(edit.find, edit.replace);
  assert.notEqual(changed, source, `scenario edit must apply to ${edit.file}`);
  writeFileSync(file, changed);
  return root;
}

function report(root, mode) {
  const result = run(process.execPath, [cli, ...mode, "--json"], { cwd: root, timeoutMs: 180_000 });
  assert.equal(result.status, 0, result.stderr || result.error);
  return JSON.parse(result.stdout);
}

const STAR = {
  file: "base.py",
  find: "return 1",
  replace: "return 2",
};

const MULTI = {
  file: "api/src/ns/trace/__init__.py",
  find: "return 1",
  replace: "return 2",
};

test("star import: `class Child(Base)` through `from base import *` gets its base at inferred", { skip },
  async (t) => {
    const root = fixture(t, "robust-py-star-import");
    const map = report(root, ["map"]);
    const extendsEdge = map.edges.find((edge) => edge.from === "models.py#Child" && edge.to === "base.py#Base");
    assert.ok(extendsEdge, `no extends edge; got ${JSON.stringify(map.edges)}`);
    assert.equal(extendsEdge.kind, "extends");
    assert.equal(extendsEdge.confidence, "inferred");
    assert.deepEqual(map.unverified, [], "a readable star import is not a mystery");
  });

test("star import: a change to the base method reaches the subclass", { skip }, async (t) => {
  const root = fixture(t, "robust-py-star-import", STAR);
  const changed = report(root, ["changed"]);
  assert.deepEqual(changed.changed.map((item) => item.id), ["base.py#Base.hello"]);
  assert.deepEqual(changed.affected.map((item) => item.id), ["models.py#Child"],
    JSON.stringify(changed.affected.map((item) => [item.id, item.distance, item.why])));
  assert.deepEqual(changed.unverified, []);
});

test("multi root: an absolute namespace import resolves across the project's own roots", { skip }, async (t) => {
  const root = fixture(t, "robust-py-multi-root");
  const map = report(root, ["map"]);
  const rows = map.edges.map((edge) => `${edge.from} -> ${edge.to} (${edge.confidence})`);
  assert.ok(rows.includes("sdk/src/ns/sdk/__init__.py -> api/src/ns/trace/__init__.py (resolved)"), rows.join("\n"));
  assert.ok(
    rows.includes("sdk/src/ns/sdk/__init__.py#Provider -> api/src/ns/trace/__init__.py#Tracer (resolved)"),
    rows.join("\n"),
  );
});

test("multi root: a bare name shared by two projects is never resolved, and never the wrong file", { skip },
  async (t) => {
    const root = fixture(t, "robust-py-multi-root");
    const map = report(root, ["map"]);
    const intoWrongProject = map.edges.filter((edge) => edge.to === "api/tests/__init__.py");
    assert.deepEqual(intoWrongProject, [], "the sdk test must not import the api `tests` package");
    const right = map.edges.find((edge) => edge.from === "sdk/tests/test_one.py" && edge.to === "sdk/tests/__init__.py");
    assert.ok(right, `no edge into the sdk tests package; got ${JSON.stringify(map.edges)}`);
    assert.equal(right.confidence, "inferred", "the importer's own project settles the name, so it is inferred");
  });

test("multi root: a change to the API method reaches the sdk subclass and its test", { skip }, async (t) => {
  const root = fixture(t, "robust-py-multi-root", MULTI);
  const changed = report(root, ["changed"]);
  assert.deepEqual(changed.changed.map((item) => item.id), ["api/src/ns/trace/__init__.py#Tracer.start"]);
  assert.deepEqual(changed.affected.map((item) => item.id).sort(), [
    "sdk/src/ns/sdk/__init__.py#Provider",
    "sdk/src/ns/sdk/__init__.py#Provider.start",
  ], JSON.stringify(changed.affected.map((item) => [item.id, item.distance, item.why])));
  assert.deepEqual(changed.tests.map((item) => item.file), ["sdk/tests/test_one.py"]);
  assert.deepEqual(changed.unverified, []);
});
