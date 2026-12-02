import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { coverageTip } from "../../../dist/commands/output.js";

const report = (root, changed = 1) => ({ source: { root }, changed: Array.from({ length: changed }, () => ({})) });

test("the coverage tip shows only for a change without collected coverage", () => {
  const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "br-tip-"));
  try {
    assert.match(coverageTip(report(root), {}) ?? "", /br coverage collect/);
    assert.equal(coverageTip(report(root, 0), {}), null);
    assert.equal(coverageTip(report(root), { BLASTRADIUS_NO_TIPS: "1" }), null);
    mkdirSync(path.join(root, ".blastradius"));
    writeFileSync(path.join(root, ".blastradius", "coverage-map.json"), "{}");
    assert.equal(coverageTip(report(root), {}), null);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
