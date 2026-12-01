import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withCallerPaths } from "../../../dist/adapters/go/list.js";

test("go list directories behind a symlink map back onto the folder the user ran in", (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "br golist "));
  t.after(() => {
    try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  });
  const real = path.join(base, "real");
  mkdirSync(path.join(real, "pkg"), { recursive: true });
  const link = path.join(base, "link");
  symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const resolved = realpathSync.native(link);
  const packages = withCallerPaths([
    { ImportPath: "m", Dir: resolved },
    { ImportPath: "m/pkg", Dir: path.join(resolved, "pkg") },
    { ImportPath: "other", Dir: path.join(base, "elsewhere") },
    { ImportPath: "broken" },
  ], link);
  assert.deepEqual(packages.map((pkg) => pkg.Dir), [link, path.join(link, "pkg"), path.join(base, "elsewhere"), undefined]);
});
