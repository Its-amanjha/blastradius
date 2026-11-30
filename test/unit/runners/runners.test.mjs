import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { selectTests, runTests } from "../../../dist/runners/index.js";
import { displayFor } from "../../../dist/runners/plan.js";
import { countGoTestPackages } from "../../../dist/runners/paths.js";
import { parseGoTestList, parsePlaywrightList, parsePytestCollected } from "../../../dist/runners/validate.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";
import { loadAjv } from "../render-json/ajv.mjs";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const repoFixtures = path.resolve(fixtures, "../../..", "fixtures");
const schema = JSON.parse(
  readFileSync(new URL("../../../schema/report.schema.json", import.meta.url), "utf8"),
);
const sampleTs = JSON.parse(
  readFileSync(new URL("../../samples/report-ts.json", import.meta.url), "utf8"),
);

const tempDirs = [];
function tempCache() {
  const dir = mkdtempSync(path.join(tmpdir(), "br-runners-"));
  tempDirs.push(dir);
  return dir;
}
process.on("exit", () => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function ctx(root, gateOpen, cacheDir) {
  return { root, cacheDir: cacheDir ?? tempCache(), runnerGateOpen: gateOpen, warn() {} };
}

function candidate(file, language, extra = {}) {
  return { file, language, confidence: "resolved", reason: "imports it", nodeId: `${file}#t`, ...extra };
}

async function withEnv(pairs, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(pairs)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function logLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// --- 1. command table ------------------------------------------------------------------

const COMMANDS = [
  {
    name: "vitest",
    root: path.join(fixtures, "vitest-app"),
    file: "src/cart.test.ts",
    language: "typescript",
    command: "npx vitest run src/cart.test.ts",
  },
  {
    name: "jest",
    root: path.join(fixtures, "jest-app"),
    file: "src/cart.test.ts",
    language: "typescript",
    command: "npx jest --runTestsByPath src/cart.test.ts",
  },
  {
    name: "playwright",
    root: path.join(fixtures, "playwright-app"),
    file: "e2e/checkout.spec.ts",
    language: "typescript",
    command: "npx playwright test e2e/checkout.spec.ts",
    note: "requires a running app",
  },
  {
    name: "cypress",
    root: path.join(fixtures, "cypress-app"),
    file: "cypress/e2e/checkout.cy.js",
    language: "typescript",
    command: 'npx cypress run --spec "cypress/e2e/checkout.cy.js"',
    note: "requires a running app",
  },
  {
    name: "node:test",
    root: path.join(fixtures, "node-app"),
    file: "src/cart.test.js",
    language: "typescript",
    command: "node --test src/cart.test.js",
  },
  {
    name: "pytest",
    root: path.join(fixtures, "py-pytest-app"),
    file: "tests/test_cart.py",
    language: "python",
    command: "python -m pytest tests/test_cart.py",
  },
  {
    name: "unittest",
    root: path.join(repoFixtures, "py-checkout"),
    file: "tests/test_cart.py",
    language: "python",
    command: "python -m unittest tests.test_cart",
  },
  {
    name: "go test",
    root: path.join(repoFixtures, "go-checkout"),
    file: "internal/cart/cart_test.go",
    language: "go",
    command: "go test ./internal/cart",
    entryFile: "./internal/cart",
  },
];

for (const row of COMMANDS) {
  test(`command table: ${row.name}`, async () => {
    const result = await selectTests({
      root: row.root,
      candidates: [candidate(row.file, row.language)],
      changedFiles: [],
      languages: [row.language],
      ctx: ctx(row.root, false),
    });
    assert.equal(result.tests.length, 1, JSON.stringify(result.tests, null, 2));
    const entry = result.tests[0];
    assert.equal(entry.command, row.command);
    assert.equal(entry.file, row.entryFile ?? row.file);
    assert.equal(entry.validated, "none");
    assert.equal("validatedReason" in entry, false, "gate closed: no check attempted, no reason");
    assert.equal(entry.note, row.note);
  });
}

test("command table: a path with a space is quoted for copy-paste", async () => {
  const root = path.join(fixtures, "vitest-app");
  const result = await selectTests({
    root,
    candidates: [candidate("src/odd dir/pad.test.ts", "typescript")],
    changedFiles: [],
    languages: ["typescript"],
    ctx: ctx(root, false),
  });
  assert.equal(result.tests[0].command, 'npx vitest run "src/odd dir/pad.test.ts"');
});

test("command table: package-manager prefixes and the cypress --spec list", () => {
  assert.equal(displayFor("vitest", "pnpm", ["a b.test.ts"]), 'pnpm exec vitest run "a b.test.ts"');
  assert.equal(displayFor("jest", "yarn", ["a.test.ts"]), "yarn jest --runTestsByPath a.test.ts");
  assert.equal(displayFor("vitest", "npm", ["a.test.ts"]), "npx vitest run a.test.ts");
  assert.equal(
    displayFor("cypress", "npm", ["a.cy.js", "b.cy.js"]),
    'npx cypress run --spec "a.cy.js,b.cy.js"',
  );
  assert.equal(displayFor("playwright", "npm", ["e2e/x.spec.ts"]), "npx playwright test e2e/x.spec.ts");
  assert.equal(displayFor("go-test", null, ["./internal/cart", "./odd dir"]), 'go test ./internal/cart "./odd dir"');
});

// --- 2. runner gate ---------------------------------------------------------------------

test("gate closed: no process is spawned and every entry is 'none' without a reason", async () => {
  const root = path.join(fixtures, "playwright-app");
  const log = path.join(tempCache(), "argv.log");
  await withEnv({ BR_FAKE_ARGV_LOG: log, BR_FAKE_FAIL: undefined }, async () => {
    const result = await selectTests({
      root,
      candidates: [candidate("e2e/checkout.spec.ts", "typescript")],
      changedFiles: ["src.ts"],
      languages: ["typescript"],
      ctx: ctx(root, false),
    });
    assert.equal(result.tests.length, 1);
    assert.equal(result.tests[0].validated, "none");
    assert.equal("validatedReason" in result.tests[0], false);
    assert.deepEqual(logLines(log), [], "the fake runner must never have been invoked");
  });
});

test("gate open: playwright list gives 'list', a real denominator and a cached result", async () => {
  const root = path.join(fixtures, "playwright-app");
  const cacheDir = tempCache();
  const log = path.join(cacheDir, "argv.log");
  await withEnv({ BR_FAKE_ARGV_LOG: log, BR_FAKE_LIST_TOTAL: "2", BR_FAKE_FAIL: undefined }, async () => {
    const result = await selectTests({
      root,
      candidates: [candidate("e2e/checkout.spec.ts", "typescript")],
      changedFiles: [],
      languages: ["typescript"],
      ctx: ctx(root, true, cacheDir),
    });
    assert.equal(result.tests[0].validated, "list");
    assert.equal(result.testsTotal, 2);
    assert.equal(result.testsTotalSource, "list");
    const invocations = logLines(log);
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].runner, "playwright");
    assert.deepEqual(invocations[0].args, ["test", "--list", "e2e/checkout.spec.ts"]);

    // same file content -> cache hit, no second spawn
    const again = await selectTests({
      root,
      candidates: [candidate("e2e/checkout.spec.ts", "typescript")],
      changedFiles: [],
      languages: ["typescript"],
      ctx: ctx(root, true, cacheDir),
    });
    assert.equal(again.tests[0].validated, "list");
    assert.equal(logLines(log).length, 1, "second select must reuse the cached list");
  });
});

test("gate open: a failed playwright list keeps the entry with 'none' and a reason", async () => {
  const root = path.join(fixtures, "playwright-app");
  const cacheDir = tempCache();
  await withEnv({ BR_FAKE_FAIL: "1", BR_FAKE_ARGV_LOG: undefined }, async () => {
    const result = await selectTests({
      root,
      candidates: [candidate("e2e/checkout.spec.ts", "typescript")],
      changedFiles: [],
      languages: ["typescript"],
      ctx: ctx(root, true, cacheDir),
    });
    assert.equal(result.tests.length, 1);
    assert.equal(result.tests[0].validated, "none");
    assert.match(result.tests[0].validatedReason, /playwright test --list failed: Error: fake runner/);
  });
});

test("gate open: cypress does a path check only and labels it 'paths'", async () => {
  const root = path.join(fixtures, "cypress-app");
  const result = await selectTests({
    root,
    candidates: [
      candidate("cypress/e2e/checkout.cy.js", "typescript"),
      candidate("cypress/e2e/other.cy.js", "typescript"),
    ],
    changedFiles: [],
    languages: ["typescript"],
    ctx: ctx(root, true),
  });
  assert.equal(result.tests.length, 2);
  for (const entry of result.tests) {
    assert.equal(entry.validated, "paths");
    assert.equal("validatedReason" in entry, false);
    assert.equal(entry.note, "requires a running app");
  }
});

test("gate open: a missing cypress spec is 'none' with a reason, never dropped", async () => {
  const root = path.join(fixtures, "cypress-app");
  const result = await selectTests({
    root,
    candidates: [candidate("cypress/e2e/missing.cy.js", "typescript")],
    changedFiles: [],
    languages: ["typescript"],
    ctx: ctx(root, true),
  });
  assert.equal(result.tests.length, 1);
  assert.equal(result.tests[0].validated, "none");
  assert.match(result.tests[0].validatedReason, /spec not found/);
});

test("gate open: go test -list gives 'collected' and the package denominator", { skip: resolveGo().toolchain ? false : "go is not installed" }, async () => {
  const root = path.join(repoFixtures, "go-checkout");
  const result = await selectTests({
    root,
    candidates: [candidate("internal/cart/cart_test.go", "go")],
    changedFiles: [],
    languages: ["go"],
    ctx: ctx(root, true),
  });
  assert.equal(result.tests[0].validated, "collected");
  assert.equal(result.testsTotal, 3);
  assert.equal(result.testsTotalSource, "collected");
});

// --- 3. merge ---------------------------------------------------------------------------

test("merge: graph + convention + runner union by path, runner-only stays inferred", async () => {
  const root = path.join(fixtures, "jest-app");
  const log = path.join(tempCache(), "argv.log");
  await withEnv({ BR_FAKE_RELATED: "src/extra.test.ts;src/cart.test.ts", BR_FAKE_ARGV_LOG: log }, async () => {
    const result = await selectTests({
      root,
      candidates: [
        candidate("src/cart.test.ts", "typescript", { confidence: "resolved", reason: "imports cart.ts" }),
      ],
      changedFiles: ["src/cart.ts"],
      languages: ["typescript"],
      ctx: ctx(root, true),
    });
    assert.equal(result.tests.length, 2, "one entry per unique file");
    const cart = result.tests.find((t) => t.file === "src/cart.test.ts");
    const extra = result.tests.find((t) => t.file === "src/extra.test.ts");
    assert.ok(cart && extra);
    assert.deepEqual(cart.sources, ["convention", "graph", "runner"]);
    assert.equal(cart.confidence, "resolved");
    assert.deepEqual(extra.sources, ["runner"]);
    assert.equal(extra.confidence, "inferred");
    assert.equal(extra.reason, "selected by jest");
    assert.equal(result.testsTotalSource, "glob");
    assert.equal(result.testsTotal, 2);
    assert.equal(logLines(log)[0].args[0], "--findRelatedTests");
  });
});

test("merge: vitest related is gated by the runner gate and merges its selection", async () => {
  const root = path.join(fixtures, "vitest-app");
  const cacheDir = tempCache();
  const log = path.join(cacheDir, "argv.log");
  await withEnv({ BR_FAKE_RELATED: "src/only-runner.test.ts", BR_FAKE_ARGV_LOG: log }, async () => {
    const closed = await selectTests({
      root,
      candidates: [],
      changedFiles: ["src/cart.ts"],
      languages: ["typescript"],
      ctx: ctx(root, false, cacheDir),
    });
    assert.equal(closed.tests.length, 1);
    assert.equal(closed.tests[0].file, "src/cart.test.ts");
    assert.deepEqual(logLines(log), []);

    const open = await selectTests({
      root,
      candidates: [],
      changedFiles: ["src/cart.ts"],
      languages: ["typescript"],
      ctx: ctx(root, true, cacheDir),
    });
    const only = open.tests.find((t) => t.file === "src/only-runner.test.ts");
    assert.ok(only, JSON.stringify(open.tests, null, 2));
    assert.equal(only.reason, "selected by vitest");
    assert.deepEqual(only.sources, ["runner"]);
    assert.equal(logLines(log)[0].runner, "vitest");
    assert.equal(logLines(log)[0].args[0], "related");
  });
});

// --- 4. conventions --------------------------------------------------------------------

test("convention: a changed Python module selects tests/test_<name>.py", async () => {
  const root = path.join(repoFixtures, "py-checkout");
  const result = await selectTests({
    root,
    candidates: [],
    changedFiles: ["shop/cart.py"],
    languages: ["python"],
    ctx: ctx(root, false),
  });
  const entry = result.tests.find((t) => t.file === "tests/test_cart.py");
  assert.ok(entry, JSON.stringify(result.tests, null, 2));
  assert.equal(entry.command, "python -m unittest tests.test_cart");
  assert.equal(entry.confidence, "inferred");
  assert.deepEqual(entry.sources, ["convention"]);
  assert.equal(result.testsTotalSource, "glob");
});

test("convention: a changed Go file selects the tests in its package", async () => {
  const root = path.join(repoFixtures, "go-checkout");
  const result = await selectTests({
    root,
    candidates: [],
    changedFiles: ["internal/cart/cart.go"],
    languages: ["go"],
    ctx: ctx(root, false),
  });
  assert.equal(result.tests.length, 1);
  assert.equal(result.tests[0].file, "./internal/cart");
  assert.equal(result.tests[0].command, "go test ./internal/cart");
  assert.deepEqual(result.tests[0].sources, ["convention"]);
});

// --- 5. schema -------------------------------------------------------------------------

const ajv = await loadAjv();
const skipSchema = ajv ? false : "ajv is not installed (run npm ci)";

test("every emitted TestEntry validates against the report schema", { skip: skipSchema }, async () => {
  const root = path.join(repoFixtures, "py-checkout");
  const result = await selectTests({
    root,
    candidates: [candidate("tests/test_cart.py", "python")],
    changedFiles: ["shop/cart.py"],
    languages: ["python"],
    ctx: ctx(root, false),
  });
  const report = { ...sampleTs, tests: result.tests };
  const validate = ajv.compile(schema);
  assert.ok(validate(report), JSON.stringify(validate.errors, null, 2));
  for (const entry of result.tests) {
    assert.equal("validatedReason" in entry, false);
  }
});

// --- 6. runners runTests + parsers -----------------------------------------------------

test("runTests: dry run prints commands, spawns nothing and returns 0", async () => {
  const root = path.join(fixtures, "vitest-app");
  const log = path.join(tempCache(), "argv.log");
  await withEnv({ BR_FAKE_ARGV_LOG: log }, async () => {
    const result = await selectTests({
      root,
      candidates: [candidate("src/cart.test.ts", "typescript")],
      changedFiles: [],
      languages: ["typescript"],
      ctx: ctx(root, false),
    });
    const code = await runTests(result.tests, { root, dryRun: true });
    assert.equal(code, 0);
    assert.deepEqual(logLines(log), []);
  });
});

test("runTests: one invocation per runner, argv reaches the bin script verbatim", async () => {
  const root = path.join(fixtures, "vitest-app");
  const log = path.join(tempCache(), "argv.log");
  await withEnv({ BR_FAKE_ARGV_LOG: log, BR_FAKE_FAIL: undefined }, async () => {
    const result = await selectTests({
      root,
      candidates: [
        candidate("src/cart.test.ts", "typescript"),
        candidate("src/odd dir/pad.test.ts", "typescript"),
      ],
      changedFiles: [],
      languages: ["typescript"],
      ctx: ctx(root, false),
    });
    const code = await runTests(result.tests, { root, dryRun: false });
    assert.equal(code, 0);
    const calls = logLines(log);
    assert.equal(calls.length, 1, "files of one runner are grouped into one invocation");
    assert.deepEqual(calls[0].args, ["run", "src/cart.test.ts", "src/odd dir/pad.test.ts"]);
  });
});

test("parsers: playwright, pytest and go list output shapes", () => {
  assert.equal(parsePlaywrightList("Listing tests:\n  [chromium] \u203a a.spec.ts:1:1 \u203a x\nTotal: 7 tests in 2 files\n"), 7);
  assert.equal(parsePlaywrightList("  [chromium] \u203a a.spec.ts:1:1 \u203a x\n  [chromium] \u203a b.spec.ts:2:1 \u203a y\n"), 2);
  assert.equal(parsePytestCollected("tests/test_a.py::test_one\ntests/test_a.py::test_two\n\n2 tests collected in 0.01s\n"), 2);
  assert.equal(parsePytestCollected("tests/test_a.py::test_one\n"), 1);
  assert.equal(parsePytestCollected("no tests collected in 0.01s\n"), 0);
  assert.equal(parseGoTestList("TestLineTotal\nTestTotal\nTestCartSum\nok  \texample.com/x/internal/cart\t0.002s\n"), 3);
});

test("Go denominator counts test packages, not test files", () => {
  // Three packages contain _test.go files; dep and extra each contain two of them.
  assert.equal(countGoTestPackages(path.join(repoFixtures, "go-regress-tests-total")), 3);
  assert.equal(countGoTestPackages(path.join(repoFixtures, "go-regress-deleted-func")), 1);
});
