import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { run, runCommand } from "../../../dist/core/proc.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));

function git(root, ...args) {
  const result = runCommand("git", args, { cwd: root });
  assert.ok(result.ok, result.stderr || result.error);
}

function br(root, ...args) {
  return run(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 180000 });
}

function json(result) {
  assert.equal(result.status, 0, result.stderr || result.error);
  return JSON.parse(result.stdout);
}

/** Copy a fixture into a temp git repository with one edit applied. */
function project(t, fixture, file, edit) {
  const root = mkdtempSync(path.join(os.tmpdir(), "br reexport "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync(path.resolve("test/fixtures", fixture), root, { recursive: true });
  git(root, "init", "-q");
  appendFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  if (edit) {
    const target = path.join(root, file);
    const before = readFileSync(target, "utf8");
    const after = edit(before);
    assert.notEqual(after, before, file);
    writeFileSync(target, after);
  }
  return root;
}

const shape = report => report.affected.map(({ id, distance, risk, why }) => [id, distance, risk, why]).sort();

test("changed follows a default re-export chain and a declaration file", t => {
  const root = project(t, "robust-ts-reexport", "src/Button/Button.js",
    text => text.replace("return props.children;", "return props.children ?? null;"));
  const report = json(br(root, "changed", "--json"));
  assert.deepEqual(report.changed.map(node => [node.id, node.changeType]), [["src/Button/Button.js#Button", "body"]]);
  assert.deepEqual(shape(report), [
    ["src/App.js#App", 1, "med", "calls Button"],
    ["src/app/Header.tsx#Header", 1, "med", "renders Button"],
  ]);
  // A file that only re-exports is a transport, not a dependent.
  for (const entry of report.affected) assert.doesNotMatch(entry.file, /index\./);
});

test("changed follows a star re-export and a namespace re-export", t => {
  const root = project(t, "robust-ts-reexport", "src/Chip/Chip.tsx",
    text => text.replace("{props.label}", '{props.label ?? ""}'));
  const report = json(br(root, "changed", "--json"));
  assert.deepEqual(report.changed.map(node => node.id), ["src/Chip/Chip.tsx#Chip"]);
  assert.deepEqual(shape(report), [["src/app/Header.tsx#Header", 1, "med", "renders Chip"]]);
});

test("uses reaches the same consumers from the file and from the symbol", t => {
  const root = project(t, "robust-ts-reexport");
  // Symbol form: the real users, routed through the re-exports. No re-export file is listed.
  const symbol = json(br(root, "uses", "src/Button/Button.js#Button", "--json"));
  assert.deepEqual(symbol.affected.map(entry => entry.id).sort(), ["src/App.js#App", "src/app/Header.tsx#Header"]);
  // File form: file granularity, so the re-export files that import this file are listed next to
  // its users. The blast radius stays local: it must not become "everything that imports the
  // package", and both real consumers must be in it.
  const file = json(br(root, "uses", "src/Button/Button.js", "--json"));
  const ids = file.affected.map(entry => entry.id).sort();
  assert.deepEqual(ids, ["src/App.js", "src/Button/index.js", "src/app/Header.tsx", "src/index.js"]);
});

test("the test total counts the tests the selector picks", t => {
  const root = project(t, "ts-regress-tests-total-sibling", "src/addDays/index.ts",
    text => text.replace("result.setDate(result.getDate() + amount);", "result.setDate(result.getDate() + amount + 0);"));
  const report = json(br(root, "changed", "--json"));
  assert.deepEqual(report.tests.map(entry => entry.file), ["src/addDays/test.ts"]);
  assert.equal(report.stats.testsTotal, 1);
  assert.equal(report.stats.testsTotalSource, "glob");
  const text = br(root, "changed");
  assert.match(text.stdout, /Tests to run: 1 of 1/);
});
