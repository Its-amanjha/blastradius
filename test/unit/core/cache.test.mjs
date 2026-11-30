import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cache } from "../../../dist/core/cache.js";

test("round trip, hash mismatch, prune, corrupt file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "br-cache-"));
  try {
    const c = Cache.load(dir);
    c.set("ts@1", "a.ts", "h1", { n: 1 });
    c.set("ts@1", "gone.ts", "h2", { n: 2 });
    c.prune("ts@1", ["a.ts"]);
    assert.equal(c.save(), true);
    const d = Cache.load(dir);
    assert.deepEqual(d.get("ts@1", "a.ts", "h1"), { n: 1 });
    assert.equal(d.get("ts@1", "a.ts", "other-hash"), undefined);
    assert.equal(d.get("ts@1", "gone.ts", "h2"), undefined);
    writeFileSync(path.join(dir, "cache.json"), "{not json");
    assert.equal(Cache.load(dir).get("ts@1", "a.ts", "h1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
