/**
 * Acceptance 5: 1,000 generated Python files — `moduleGraph` cold (one helper process for the
 * misses) and warm (disk cache hit, no helper process).
 *
 * Two cold numbers are reported, because they measure different things on this machine:
 *   - first touch: the very first read of 1000 freshly written files pays an on-access
 *     antivirus scan that has nothing to do with the adapter;
 *   - cold analysis: a second cold run (fresh analysis cache, files already known) is the
 *     adapter's real cold cost.
 * Warm is a cache hit with the in-memory memo cleared, so it exercises cache.json.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import { clearFactMemo } from "../../../dist/adapters/python/facts.js";
import { fileRefs, listFiles, makeContext, pythonSkip, removeDir, tempDir } from "./harness.mjs";

const skip = await pythonSkip();
const root = tempDir("br-py-speed-");
const cacheA = tempDir("br-py-speed-cache-a-");
const cacheB = tempDir("br-py-speed-cache-b-");
after(() => {
  removeDir(root);
  removeDir(cacheA);
  removeDir(cacheB);
});

const COUNT = 1000;
mkdirSync(path.join(root, "pkg"), { recursive: true });
for (let i = 0; i < COUNT; i += 1) {
  const next = String((i + 1) % COUNT).padStart(3, "0");
  const name = String(i).padStart(3, "0");
  writeFileSync(
    path.join(root, "pkg", `mod${name}.py`),
    [
      `"""Generated module ${i}."""`,
      "import os",
      `from . import mod${next}`,
      "from typing import Optional",
      "",
      "router = APIRouter()",
      "",
      "",
      `@router.post("/api/item${i}")`,
      `def handler_${i}(request, *, dry: bool = False) -> Optional[str]:`,
      `    total = compute_${i}(request)`,
      "    for row in request.rows:",
      "        total += row.value",
      "    return str(total)",
      "",
      "",
      `class Model${i}:`,
      "    @property",
      "    def total(self):",
      "        return self._total",
      "",
      "    async def save(self):",
      "        return self.store.save(self)",
      "",
      "",
      "if __name__ == '__main__':",
      `    handler_${i}(None)`,
      "",
    ].join("\n"),
  );
}
const files = fileRefs(root, listFiles(root, (p) => p.endsWith(".py")));
assert.equal(files.length, COUNT);

async function timed(cacheDir) {
  const start = performance.now();
  const graph = await pythonAdapter.moduleGraph(files, makeContext(root, cacheDir));
  return { graph, ms: performance.now() - start };
}

test(`moduleGraph analyses ${COUNT} files cold and warm`, { skip, timeout: 300_000 }, async (t) => {
  clearFactMemo();
  const first = await timed(cacheA);

  clearFactMemo();
  const cold = await timed(cacheB);

  clearFactMemo();
  const warm = await timed(cacheB);

  t.diagnostic(
    `first touch: ${first.ms.toFixed(0)} ms | cold analysis (fresh cache, files known): ${cold.ms.toFixed(0)} ms | warm (cache hit): ${warm.ms.toFixed(0)} ms — ${COUNT} files, ${cold.graph.edges.length} import edges`,
  );

  for (const graph of [first.graph, cold.graph, warm.graph]) {
    assert.equal(graph.nodes.length, COUNT);
    assert.equal(graph.edges.length, cold.graph.edges.length);
  }
  assert.ok(cold.graph.edges.length > 900, `expected import edges, got ${cold.graph.edges.length}`);
  assert.ok(cold.ms < 60_000, `cold run took ${cold.ms.toFixed(0)} ms`);
  assert.ok(warm.ms < cold.ms, `warm run (${warm.ms.toFixed(0)} ms) should beat cold (${cold.ms.toFixed(0)} ms)`);
});
