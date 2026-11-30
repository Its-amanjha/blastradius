import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { TARGETS, resolveTargets, rootFromArgs } from "../../../scripts/measure/targets.mjs";

test("targets carry a full commit SHA and unique names", () => {
  const names = new Set();
  for (const target of TARGETS) {
    assert.match(target.commit, /^[0-9a-f]{40}$/);
    assert.ok(!names.has(target.name));
    names.add(target.name);
    assert.ok(target.sourceGlobs.length > 0);
    assert.ok(["typescript", "python", "go"].includes(target.language));
  }
  assert.deepEqual([...names].sort(), ["aiohttp", "date-fns", "echo", "werkzeug"]);
});

test("Go target has no proxy variables and offline module settings", () => {
  const echo = TARGETS.find((t) => t.name === "echo");
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    assert.ok(!(key in echo.env));
  }
  assert.equal(echo.env.GOPROXY, "off");
  assert.equal(echo.env.GOTOOLCHAIN, "local");
  assert.equal(echo.env.GOFLAGS, "-mod=readonly");
});

test("root comes from an argument first, then the environment", () => {
  const scratch = path.join(os.tmpdir(), "blastradius-targets-scratch");
  const other = path.join(os.tmpdir(), "blastradius-targets-other");
  assert.equal(rootFromArgs(["--root", scratch], { BLASTRADIUS_M9_ROOT: other }), path.resolve(scratch));
  assert.equal(rootFromArgs([], { BLASTRADIUS_M9_ROOT: other }), path.resolve(other));
});

test("resolveTargets returns absolute clone paths", () => {
  const scratch = path.join(os.tmpdir(), "blastradius-targets-scratch");
  const resolved = resolveTargets(scratch, ["echo"]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].clonePath, path.join(path.resolve(scratch), "echo"));
});
