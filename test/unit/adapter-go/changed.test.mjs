import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createGoAdapter } from "../../../dist/adapters/go/index.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";

// changedSymbols needs the real helper; the degraded CI job sets BLASTRADIUS_GO to a missing path.
const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";
const FIXTURES = fileURLToPath(new URL("../../fixtures", import.meta.url));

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
    expect: { id: "gone.go#Gone", symbol: "Gone", kind: "function", changeType: "removed", exported: true, hunks: [[3, 3]] },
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

async function fromFixture(name, edit) {
  const root = mkdtempSync(path.join(tmpdir(), `brgo-regress-${name} `));
  const cacheDir = path.join(root, "cache");
  try {
    cpSync(path.join(FIXTURES, name), root, { recursive: true });
    return { root, cacheDir, ...edit(root) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test("deleted function inside a modified file maps to oldText and is reported as deleted", { skip: goSkip }, async () => {
  const { root, cacheDir, file, oldText, hunks } = await fromFixture("go-regress-deleted-func", (root) => {
    const file = "calc/calc.go";
    const oldText = readFileSync(path.join(root, file), "utf8");
    writeFileSync(path.join(root, file), oldText.replace(/\nfunc mul[\s\S]*$/, "\n"));
    return { file, oldText, hunks: [{ oldStart: 8, oldLines: 3, newStart: 8, newLines: 0 }] };
  });
  try {
    const adapter = createGoAdapter(process.env, { cacheDir });
    const ctx = { root, cacheDir, runnerGateOpen: false, warn: () => {} };
    const out = await adapter.changedSymbols([{ file, status: "modified", hunks, oldText }], ctx);
    assert.deepEqual(out.map((item) => ({ id: item.id, symbol: item.symbol, line: item.line, changeType: item.changeType })), [
      { id: "calc/calc.go#mul", symbol: "mul", line: 8, changeType: "removed" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two hunks inside one declaration produce one changed symbol", { skip: goSkip }, async () => {
  const { root, cacheDir, file, oldText, hunks } = await fromFixture("go-regress-two-hunk-change", (root) => {
    const file = "shape/shape.go";
    const current = readFileSync(path.join(root, file), "utf8");
    const oldText = current.replace('return "empty"', 'return "blank"').replace('return "rectangle"', 'return "box"');
    assert.notEqual(oldText, current);
    return {
      file,
      oldText,
      hunks: [6, 14].map((line) => ({ oldStart: line, oldLines: 1, newStart: line, newLines: 1 })),
    };
  });
  try {
    const adapter = createGoAdapter(process.env, { cacheDir });
    const ctx = { root, cacheDir, runnerGateOpen: false, warn: () => {} };
    const out = await adapter.changedSymbols([{ file, status: "modified", hunks, oldText }], ctx);
    assert.equal(out.length, 1, JSON.stringify(out));
    assert.deepEqual(
      { id: out[0].id, changeType: out[0].changeType, hunks: out[0].hunks },
      { id: "shape/shape.go#Describe", changeType: "body", hunks: [[6, 6], [14, 14]] },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("testSelector claims only _test.go and emits no runner commands", async () => {
  const adapter = createGoAdapter();
  const selector = await adapter.testSelector();
  assert.equal(selector.isTestFile("internal/cart/cart_test.go"), true);
  assert.equal(selector.isTestFile("internal/cart/cart.go"), false);
  assert.deepEqual(await selector.plan(["internal/cart/cart_test.go"], {}), []);
});
