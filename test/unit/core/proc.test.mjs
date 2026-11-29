import { test } from "node:test";
import assert from "node:assert/strict";
import { run, which, runCommand } from "../../../dist/core/proc.js";

test("arguments with spaces, quotes and shell metacharacters arrive verbatim", () => {
  const args = ["a b", 'say "hi"', "x & y | z", "$HOME", "%PATH%"];
  const r = run(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args]);
  assert.equal(r.ok, true, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
});

test("stdin input is delivered", () => {
  const r = run(
    process.execPath,
    ["-e", "let t='';process.stdin.on('data',d=>t+=d).on('end',()=>process.stdout.write(t.toUpperCase()))"],
    { input: "hello" },
  );
  assert.equal(r.stdout, "HELLO");
});

test("batch shims are refused on Windows", { skip: process.platform !== "win32" && "Windows only" }, () => {
  const r = run("C:\\some\\tool.cmd", []);
  assert.equal(r.ok, false);
  assert.match(r.error, /batch shims need a shell/);
});

test("which finds node; runCommand reports a missing command", () => {
  assert.ok(which("node"));
  const r = runCommand("definitely-not-a-real-command-xyz", []);
  assert.equal(r.ok, false);
  assert.match(r.error, /not found on PATH/);
});
