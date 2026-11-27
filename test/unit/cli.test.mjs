import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

function br(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("--version prints the package version and exits 0", () => {
  const r = br("--version");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), pkg.version);
});

test("unimplemented commands say so and exit 3", () => {
  for (const command of ["changed", "uses", "test", "report", "map"]) {
    const r = br(command);
    assert.equal(r.status, 3, `${command}: ${r.stderr}`);
    assert.match(r.stderr, /not implemented/);
  }
});
