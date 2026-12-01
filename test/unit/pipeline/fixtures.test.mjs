import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { run, runCommand, which } from "../../../dist/core/proc.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";
import { resolvePython } from "../../../dist/adapters/python/toolchain.js";
import { adapters } from "../../../dist/registry.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const schema = JSON.parse(readFileSync(new URL("../../../schema/report.schema.json", import.meta.url), "utf8"));
const validate = new Ajv2020().compile(schema);

function git(root, ...args) {
  const result = runCommand("git", args, { cwd: root });
  assert.ok(result.ok, result.stderr || result.error);
}

function br(root, ...args) {
  // Generous limit: correctness is tested here; speed is measured separately (cold Go/TS runs are slow under load).
  return run(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 180000 });
}

function jsonResult(result) {
  assert.equal(result.status, 0, result.stderr || result.error);
  const parsed = JSON.parse(result.stdout);
  assert.ok(validate(parsed), JSON.stringify(validate.errors));
  return parsed;
}

function temp(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "br pipeline "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return root;
}

function fixture(t, name) {
  const root = temp(t);
  cpSync(path.resolve("test/fixtures", name), root, { recursive: true });
  git(root, "init", "-q");
  appendFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const key = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const scenario = key.scenarios[0];
  const file = path.join(root, scenario.change.file);
  const source = readFileSync(file, "utf8");
  let changed;
  if (key.language === "go") changed = source.replace(/\breturn sum\b/, "return sum + 1");
  else if (key.language === "python") changed = source.replace(/(def calculate_total\([^\n]+)\):/, "$1, tax=0):");
  else changed = source.replace(/(return [^\n;]+)(;)/, "/* updated */ $1$2");
  assert.notEqual(changed, source, scenario.change.file);
  writeFileSync(file, changed);
  return { root, key, scenario };
}

for (const name of ["ts-basic", "ts-checkout", "py-basic", "py-checkout", "go-basic", "go-checkout"]) {
  test(`fixture ${name} emits a valid report`, t => {
    const { root, key, scenario } = fixture(t, name);
    const result = br(root, "changed", "--json");
    const report = jsonResult(result);
    assert.deepEqual(report.changedFiles, [scenario.change.file]);
    assert.match(report.source.sha, /^[0-9a-f]{40}$/);
    assert.equal(report.source.dirty, true);
    const usable = report.changed.some(node => node.symbol === scenario.change.symbol);
    if (usable) {
      const actual = report.affected.map(({ id, distance, risk }) => [id, distance, risk]).sort();
      const expected = scenario.affected.map(({ id, distance, risk }) => [id, distance, risk]).sort();
      assert.deepEqual(actual, expected);
      assert.ok(report.changed.some(node => node.symbol === scenario.change.symbol &&
        node.changeType === scenario.change.changeType));
      t.diagnostic(`${name} affected: ${JSON.stringify(actual)}`);
    } else {
      assert.ok(report.warnings.some(warning => warning.startsWith(key.language + ":")), report.warnings.join("\n"));
      t.diagnostic(report.warnings.join("\n"));
    }
    if (name === "ts-checkout" && usable) {
      assert.equal(br(root, "changed", "--fail-on", "high").status, 2);
      assert.equal(br(root, "changed", "--fail-on", "none").status, 0);
      const text = br(root, "changed", "--top", "2");
      assert.match(text.stdout, /POST \/api\/checkout|POST \/api\/legacy/);
      const fromLine = jsonResult(br(root, "uses", `${scenario.change.file}:${scenario.change.line}`, "--depth", "1", "--json"));
      assert.ok(fromLine.affected.some(node => node.symbol === "placeOrder" && node.distance === 1));
      assert.ok(fromLine.affected.every(node => node.distance === 1));
    }
  });
}

test("empty Git history, no configs or tests, syntax errors, and spaces", t => {
  const root = temp(t);
  git(root, "init", "-q");
  mkdirSync(path.join(root, "odd dir"));
  writeFileSync(path.join(root, "odd dir", "broken.ts"), "export function incomplete( {\n");
  writeFileSync(path.join(root, "broken.py"), "def broken(\n");
  writeFileSync(path.join(root, "broken.go"), "package main\nfunc broken(\n");
  const report = jsonResult(br(root, "changed", "--json"));
  assert.equal(report.source.sha, null);
  assert.deepEqual(report.changedFiles, ["broken.go", "broken.py", "odd dir/broken.ts"]);
  assert.deepEqual(report.tests, []);
  assert.equal(report.stats.testsTotal, 0);
});

test("missing toolchains degrade and preserve the changed files", t => {
  const root = temp(t);
  git(root, "init", "-q");
  writeFileSync(path.join(root, "sample.py"), "def sample(): return 0\n");
  writeFileSync(path.join(root, "sample.go"), "package main\nfunc sample() {}\n");
  // Really hide the toolchains: a fresh env (not a copy; Windows env names are case-insensitive)
  // whose PATH holds only git, with no standard Go install location to fall back to.
  const gitExe = runCommand("git", ["--exec-path"]).ok ? path.dirname(which("git")) : "";
  const env = {
    SystemRoot: process.env.SystemRoot ?? "", TEMP: os.tmpdir(), TMP: os.tmpdir(), HOME: os.homedir(),
    USERPROFILE: os.homedir(), LOCALAPPDATA: process.env.LOCALAPPDATA ?? os.tmpdir(),
    PATH: gitExe, ProgramFiles: path.join(root, "no-program-files"),
    BLASTRADIUS_PYTHON: "missing-python", BLASTRADIUS_GO: "missing-go",
  };
  const report = jsonResult(run(process.execPath, [cli, "changed", "--json"], { cwd: root, env, timeoutMs: 60000 }));
  assert.deepEqual(report.changedFiles, ["sample.go", "sample.py"]);
  // Standard Go install locations are not controlled by this env on macOS/Linux; assert the
  // degradation warning only when the toolchain really could not be found.
  if (!resolvePython(env).toolchain) {
    assert.ok(report.warnings.some(warning => warning.startsWith("python:")));
  }
  if (!resolveGo(env).toolchain) {
    assert.ok(report.warnings.some(warning => warning.startsWith("go:")));
  }
});

test("map works outside Git and changed reports a clear error", t => {
  const root = temp(t);
  writeFileSync(path.join(root, "test.ts"), "export function mapped() { return 1; }");
  const changed = br(root, "changed");
  assert.equal(changed.status, 3);
  assert.match(changed.stderr, /No Git repository/);
  const mapped = br(root, "map", "--json");
  assert.equal(mapped.status, 0, mapped.stderr);
  const graph = JSON.parse(mapped.stdout);
  assert.ok(graph.nodes.some(node => node.id === "test.ts"));
  if (adapters.some(adapter => adapter.id === "typescript")) {
    assert.ok(graph.nodes.some(node => node.id === "test.ts#mapped"));
  }
});

test("report writes offline HTML and changed --out writes JSON", t => {
  const root = temp(t);
  git(root, "init", "-q");
  writeFileSync(path.join(root, "source.ts"), "export function sample() {}\n");
  const out = br(root, "report", "--out", "my report.html");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /my report\.html/);
  assert.match(readFileSync(path.join(root, "my report.html"), "utf8"), /<!doctype html>/i);
  const changed = br(root, "changed", "--lang", "ts", "--out", "my changes.json");
  assert.equal(changed.status, 0, changed.stderr);
  assert.ok(validate(JSON.parse(readFileSync(path.join(root, "my changes.json"), "utf8"))));
});

for (const [folder, options] of [
  ["test/fixtures/ts-regress-deleted-symbol", { deleteFunction: true }],
  ["test/fixtures/ts-regress-renamed-symbol", { renameFunction: true }],
  ["test/fixtures/ts-regress-const-symbol", { constant: true }],
  ["test/unit/pipeline/symbol-fixtures/python", { toolchain: resolvePython().toolchain }],
  ["test/unit/pipeline/symbol-fixtures/go", { toolchain: resolveGo().toolchain }],
]) {
  const key = JSON.parse(readFileSync(path.join(folder, "expected.json"), "utf8"));
  for (const scenario of key.scenarios) {
    test(`${path.basename(folder)}: ${scenario.name}`,
      { skip: "toolchain" in options && !options.toolchain }, t => {
        const root = temp(t);
        cpSync(folder, root, { recursive: true });
        git(root, "init", "-q");
        appendFileSync(path.join(root, ".git/info/exclude"), "\n.blastradius/\n");
        git(root, "add", ".");
        git(root, "-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
        const file = path.join(root, scenario.change.file);
        const old = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
        const edit = scenario.edit ?? (options.deleteFunction ? { from: old, to: "" } :
          options.renameFunction ? { from: "calculateTotal", to: "calculateSubtotal" } : { from: "= 3", to: "= 4" });
        const next = old.replace(edit.from, edit.to);
        assert.notEqual(old, next);
        writeFileSync(file, next);
        const report = jsonResult(br(root, "changed", "--json"));
        const subset = (actual, expected) => Object.fromEntries(Object.keys(expected).map(key => [key, actual[key]]));
        const expectedChanged = scenario.expectedChanged ?? key.expectedChanged;
        assert.deepEqual(report.changed.map(x => x.id).sort(), expectedChanged.map(x => x.id).sort());
        for (const changed of expectedChanged) assert.deepEqual(subset(report.changed.find(x => x.id === changed.id), changed), changed);
        assert.deepEqual(report.affected.map(x => x.id).sort(), scenario.affected.map(x => x.id).sort());
        for (const affected of scenario.affected) assert.deepEqual(subset(report.affected.find(x => x.id === affected.id), affected), affected);
        assert.deepEqual(report.tests.map(x => x.file).sort(), scenario.tests.map(x => x.file).sort());
        for (const expected of scenario.tests) assert.deepEqual(subset(report.tests.find(x => x.file === expected.file), expected), expected);
      });
  }
}
