import test from "node:test";
import assert from "node:assert/strict";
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
  assert.equal(rootFromArgs(["--root", "C:\\scratch"], { BLASTRADIUS_M9_ROOT: "D:\\other" }), "C:\\scratch");
  assert.equal(rootFromArgs([], { BLASTRADIUS_M9_ROOT: "D:\\other" }), "D:\\other");
});

test("resolveTargets returns absolute clone paths", () => {
  const resolved = resolveTargets("C:\\scratch", ["echo"]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].clonePath, pathJoin("C:\\scratch", "echo"));
});

function pathJoin(a, b) {
  return `${a.replace(/\\$/, "")}\\${b}`;
}
