import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

function br(args, opts = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", ...opts });
}

test("--version prints the package version and exits 0", () => {
  const r = br(["--version"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), pkg.version);
});

test("--help lists every command", () => {
  const r = br(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  for (const command of ["changed", "uses", "test", "report", "map", "doctor"]) assert.match(r.stdout, new RegExp(`\\b${command}\\b`));
});

test("an unknown command is a tool error (exit 3)", () => {
  const r = br(["frobnicate"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /unknown command/i);
});

test("changed outside a git repository fails clearly with exit 3", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "br-nogit-"));
  try {
    writeFileSync(path.join(dir, "a.py"), "x = 1\n");
    const r = br(["changed"], { cwd: dir });
    if (r.status === 3) assert.match(r.stderr, /git/i);
    else assert.fail(`expected exit 3 outside a git repository, got ${r.status}: ${r.stdout}${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
