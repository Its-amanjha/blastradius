import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { run } from "../../../dist/core/proc.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));

test("unknown flags exit 3 and help documents failure thresholds", () => {
  const error = run(process.execPath, [cli, "changed", "--not-a-flag"]);
  assert.equal(error.status, 3);
  assert.match(error.stderr, /unknown option/i);
  const help = run(process.execPath, [cli, "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--fail-on high exits 2/);
});

test("uses requires a target and depth must be an integer", () => {
  const absent = run(process.execPath, [cli, "uses"]);
  assert.equal(absent.status, 3);
  assert.match(absent.stderr, /Usage: br uses/);
  const bad = run(process.execPath, [cli, "uses", "thing", "--depth", "0.5"]);
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /--depth must be a non-negative integer/);
});
