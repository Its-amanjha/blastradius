import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";
import { resolvePython } from "../../../dist/adapters/python/toolchain.js";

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
  // A fresh env object (not a copy): Windows env names are case-insensitive, so overriding a
  // copied "ProgramFiles" can leave the original "PROGRAMFILES" visible to the child.
  const env = {
    SystemRoot: process.env.SystemRoot ?? "",
    PATH: "",
    ProgramFiles: path.join(os.tmpdir(), "blastradius-no-program-files"),
  };
  const r = spawnSync(process.execPath, [cli, "doctor", fixture], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  // macOS/Linux may have Go in a standard location not controlled by the environment.
  // Assert what this environment can actually hide, on every platform.
  if (resolvePython(env).toolchain) assert.doesNotMatch(r.stdout, /missing\s+python/);
  else assert.match(r.stdout, /missing\s+python\s+python unavailable/);
  if (resolveGo(env).toolchain) assert.doesNotMatch(r.stdout, /missing\s+go/);
  else assert.match(r.stdout, /missing\s+go\s+go unavailable/);
});
