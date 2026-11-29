import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("../../fixtures/polyglot-m1", import.meta.url));

test("M1: doctor reports environment and per-language counts, survives syntax errors", () => {
  const r = spawnSync(process.execPath, [cli, "doctor", fixture], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^environment$/m);
  assert.match(r.stdout, /^\s+\S+\s+node\s+v\d+/m);
  assert.match(r.stdout, /^\s+python\s+2 files$/m);
  assert.match(r.stdout, /^\s+go\s+2 files$/m);
  assert.match(r.stdout, /^\s+other\s+\d+ files$/m);
});

test("doctor never fails when toolchains are missing", () => {
  const r = spawnSync(process.execPath, [cli, "doctor", fixture], {
    encoding: "utf8",
    // A fresh env object (not a copy): Windows env names are case-insensitive, so overriding a
    // copied "ProgramFiles" can leave the original "PROGRAMFILES" visible to the child.
    env: { SystemRoot: process.env.SystemRoot ?? "", PATH: "", ProgramFiles: "Z:\\nowhere" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /missing\s+python\s+python unavailable/);
  assert.match(r.stdout, /missing\s+go\s+go unavailable/);
});
