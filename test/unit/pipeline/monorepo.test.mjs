import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { run, runCommand } from "../../../dist/core/proc.js";
import { showFiles } from "../../../dist/core/git.js";

test("git batch reads base text with spaces, multibyte characters and missing objects", () => {
  const requests = ["one space.ts", "missing.ts", "two.ts"];
  const first = "export const cafe = 'caf\u00e9';\n";
  const last = "line one\nline two";
  let calls = 0;
  const blobs = showFiles(".", "HEAD", requests, (_cwd, args, input) => {
    calls++;
    assert.deepEqual(args, ["cat-file", "--batch", "-Z"]);
    assert.equal(input, requests.map(file => "HEAD:./" + file).join("\0") + "\0");
    return { ok: true, status: 0, stderr: "", stdout:
      `abcd blob ${Buffer.byteLength(first)}\0${first}\0HEAD:./missing.ts missing\0efab blob ${Buffer.byteLength(last)}\0${last}\0` };
  });
  assert.equal(calls, 1);
  assert.deepEqual([...blobs.entries()], [["one space.ts", first], ["two.ts", last]]);
});

test("br changed traverses workspace packages and preserves warm report content", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "br monorepo pipeline "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  cpSync("test/fixtures/ts-monorepo", root, { recursive: true });
  // An unrelated adapter must never probe its toolchain for a TS-only diff.
  writeFileSync(path.join(root, "unrelated.py"), "def unrelated(): pass\n");
  const git = (...args) => {
    const result = runCommand("git", args, { cwd: root });
    assert.ok(result.ok, result.stderr || result.error);
  };
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const key = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const scenario = key.scenarios[0];
  const file = path.join(root, scenario.change.file);
  writeFileSync(file, readFileSync(file, "utf8").replace("amount + fee()", "amount + fee() + 1"));
  const validate = new Ajv2020().compile(JSON.parse(readFileSync("schema/report.schema.json", "utf8")));
  const analyze = () => {
    const result = run(process.execPath, [path.resolve("dist/cli.js"), "changed", "--json"], {
      cwd: root, timeoutMs: 90000,
    });
    assert.equal(result.status, 0, result.stderr || result.error);
    const report = JSON.parse(result.stdout);
    assert.ok(validate(report), JSON.stringify(validate.errors));
    return report;
  };
  const cold = analyze();
  const warm = analyze();
  assert.equal(cold.changed[0].symbol, scenario.change.symbol);
  assert.equal(cold.changed[0].changeType, scenario.change.changeType);
  assert.deepEqual(cold.affected.map(({ id, distance, risk }) => ({ id, distance, risk })), scenario.affected);
  assert.deepEqual(cold.source.languages, ["python", "typescript"]);
  assert.deepEqual(cold.warnings, []);
  assert.deepEqual({ ...warm, stats: { ...warm.stats, ms: 0 } }, { ...cold, stats: { ...cold.stats, ms: 0 } });
});
