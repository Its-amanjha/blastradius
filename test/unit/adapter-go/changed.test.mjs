import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createGoAdapter } from "../../../dist/adapters/go/index.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";

// changedSymbols needs the real helper; the degraded CI job sets BLASTRADIUS_GO to a missing path.
const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";

async function runCase(name, input) {
  const root = mkdtempSync(path.join(tmpdir(), `brgo-changed-${name} `));
  const cacheDir = path.join(root, "cache");
  try {
    writeFileSync(path.join(root, "go.mod"), "module example.com/changed\n\ngo 1.21\n");
    if (input.status !== "deleted") writeFileSync(path.join(root, input.file), input.after);
    const adapter = createGoAdapter(process.env, { cacheDir });
    const ctx = { root, cacheDir, runnerGateOpen: false, warn: () => {} };
    const diff = {
      file: input.file,
      status: input.status,
      hunks: [{ oldStart: input.line, oldLines: 1, newStart: input.line, newLines: 1 }],
      ...(input.before !== undefined ? { oldText: input.before } : {}),
    };
    const out = await adapter.changedSymbols([diff], ctx);
    assert.equal(out.length, 1, `${name}: expected one changed symbol, got ${JSON.stringify(out)}`);
    return out[0];
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const cases = [
  {
    name: "body",
    file: "calc.go",
    status: "modified",
    line: 4,
    before: "package changed\n\nfunc Total(items []int) int {\n\treturn 1\n}\n",
    after: "package changed\n\nfunc Total(items []int) int {\n\treturn 2\n}\n",
    expect: { id: "calc.go#Total", symbol: "Total", kind: "function", changeType: "body", exported: true, hunks: [[4, 4]] },
  },
  {
    name: "signature",
    file: "calc.go",
    status: "modified",
    line: 3,
    before: "package changed\n\nfunc Total(items []int) int {\n\treturn 1\n}\n",
    after: "package changed\n\nfunc Total(items []int64) int {\n\treturn 1\n}\n",
    expect: { id: "calc.go#Total", symbol: "Total", kind: "function", changeType: "signature", exported: true, hunks: [[3, 3]] },
  },
  {
    name: "added",
    file: "extra.go",
    status: "added",
    line: 3,
    after: "package changed\n\nfunc Extra() int { return 0 }\n",
    expect: { id: "extra.go#Extra", symbol: "Extra", kind: "function", changeType: "added", exported: true, hunks: [[3, 3]] },
  },
  {
    name: "deleted",
    file: "gone.go",
    status: "deleted",
    line: 3,
    before: "package changed\n\nfunc Gone() int { return 0 }\n",
    expect: { id: "gone.go#Gone", symbol: "Gone", kind: "function", changeType: "deleted", exported: true, hunks: [[3, 3]] },
  },
  {
    name: "method",
    file: "cart.go",
    status: "modified",
    line: 5,
    before: "package changed\n\ntype Cart struct{}\n\nfunc (c *Cart) Sum() int { return 1 }\n",
    after: "package changed\n\ntype Cart struct{}\n\nfunc (c *Cart) Sum() int { return 2 }\n",
    expect: { id: "cart.go#Cart.Sum", symbol: "Sum", kind: "method", changeType: "body", exported: true, hunks: [[5, 5]] },
  },
  {
    name: "var block",
    file: "vars.go",
    status: "modified",
    line: 5,
    before: "package changed\n\nvar (\n\tA = 1\n\tB = 2\n)\n",
    after: "package changed\n\nvar (\n\tA = 1\n\tB = 3\n)\n",
    // Package-level var/const uses the `variable` node kind (model.ts).
    expect: { id: "vars.go#B", symbol: "B", kind: "variable", changeType: "signature", exported: true, hunks: [[5, 5]] },
  },
];

for (const entry of cases) {
  test(`changedSymbols: ${entry.name}`, { skip: goSkip }, async () => {
    const got = await runCase(entry.name, entry);
    for (const [field, value] of Object.entries(entry.expect)) {
      assert.deepEqual(got[field], value, `${field}`);
    }
    assert.equal(got.language, "go");
  });
}

test("testSelector claims only _test.go and emits no runner commands", async () => {
  const adapter = createGoAdapter();
  const selector = await adapter.testSelector();
  assert.equal(selector.isTestFile("internal/cart/cart_test.go"), true);
  assert.equal(selector.isTestFile("internal/cart/cart.go"), false);
  assert.deepEqual(await selector.plan(["internal/cart/cart_test.go"], {}), []);
});
