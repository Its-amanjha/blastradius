/**
 * Implicit protocol calls end to end through the CLI, on the regression fixture whose answer key
 * was written by hand: changing a `__repr__`, a `__len__` or a `__str__` body must reach the
 * functions that only touch the object through `repr()`, `len()` and `print()`.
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
const key = JSON.parse(readFileSync(path.resolve("test/fixtures/py-regress-implicit-methods/expected.json"), "utf8"));

function git(root, ...args) {
  const result = run("git", args, { cwd: root });
  assert.ok(result.ok, result.stderr || result.error);
}

/** A scratch git checkout of the fixture with one scenario edit applied. */
function fixture(t, edit) {
  const root = mkdtempSync(path.join(os.tmpdir(), "br implicit methods "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(path.resolve("test/fixtures/py-regress-implicit-methods"), root, { recursive: true });
  git(root, "init", "-q");
  appendFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const file = path.join(root, ...edit.file.split("/"));
  const source = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  const changed = source.replace(edit.from, edit.to);
  assert.notEqual(changed, source, `scenario edit must apply to ${edit.file}`);
  writeFileSync(file, changed);
  return root;
}

for (const scenario of key.scenarios) {
  test(`implicit methods: ${scenario.name}`, { skip }, (t) => {
    const root = fixture(t, { ...scenario.edit, file: scenario.change.file });
    const result = run(process.execPath, [cli, "changed", "--json"], { cwd: root, timeoutMs: 180_000 });
    assert.equal(result.status, 0, result.stderr || result.error);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.changed.map((item) => [item.id, item.changeType]),
      [[`${scenario.change.file}#${scenario.change.symbol}`, scenario.change.changeType]],
      JSON.stringify(report.changed.map((item) => [item.id, item.changeType])));
    assert.deepEqual(report.affected.map((item) => [item.id, item.distance, item.risk]).sort(),
      scenario.affected.map((item) => [item.id, item.distance, item.risk]).sort(),
      JSON.stringify(report.affected.map((item) => [item.id, item.distance, item.why])));
    assert.deepEqual(report.unverified, [], "every site is linked, so nothing is listed as unknown");
    assert.deepEqual(report.tests.map((item) => item.file), scenario.tests.map((item) => item.file));
  });
}
