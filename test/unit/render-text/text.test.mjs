import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderText } from "../../../dist/render/text.js";

function sample(language) {
  return JSON.parse(
    readFileSync(new URL(`../../samples/report-${language}.json`, import.meta.url), "utf8"),
  );
}

function golden(language) {
  return readFileSync(new URL(`./golden/${language}.txt`, import.meta.url), "utf8");
}

for (const language of ["ts", "py", "go"]) {
  test(`golden output for ${language}: byte-for-byte match with §4.1 structure`, () => {
    assert.equal(renderText(sample(language), { color: false, top: 20 }), golden(language));
  });
}

test(`--top 2 prints two affected items and "… and 3 more"`, () => {
  const out = renderText(sample("ts"), { color: false, top: 2 });
  const affectedLines = out.split("\n").filter((line) => /^  (HIGH|MED|LOW)  /.test(line));
  assert.equal(affectedLines.length, 2);
  assert.match(out, /^  HIGH  placeOrder\(\)/m);
  assert.match(out, /^  HIGH  useCart\(\)/m);
  assert.doesNotMatch(out, /invoicePdf|OrderSummary|formatCurrency/);
  assert.ok(out.includes("  … and 3 more"), out);
});

test("color: true emits ANSI codes, color: false emits none", () => {
  const report = sample("ts");
  const colored = renderText(report, { color: true, top: 20 });
  const plain = renderText(report, { color: false, top: 20 });
  assert.match(colored, /\x1b\[/);
  assert.doesNotMatch(plain, /\x1b\[/);
  assert.ok(colored.includes("\x1b[31mHIGH\x1b[0m"));
  assert.ok(colored.includes("\x1b[33mMED\x1b[0m"));
  assert.ok(colored.includes("\x1b[2mLOW\x1b[0m"));
});

test("column widths come from the data, not fixed constants", () => {
  const report = sample("ts");
  const out = renderText(report, { color: false, top: 20 });
  const lines = out.split("\n");
  const whyColumns = lines
    .filter((line) => /^  (HIGH|MED|LOW)  /.test(line))
    .map((line) => line.indexOf("calls ") >= 0 ? line.indexOf("calls ") : line.indexOf("renders ") >= 0 ? line.indexOf("renders ") : line.indexOf("name match"));
  assert.ok(whyColumns.every((column) => column === whyColumns[0]), whyColumns.join(","));
  const testColumns = lines
    .filter((line) => /^  .*\.test\./.test(line))
    .map((line) => line.lastIndexOf("  "));
  assert.ok(testColumns.every((column) => column === testColumns[0]), testColumns.join(","));
});

function synthetic() {
  const report = structuredClone(sample("ts"));
  report.changedFiles = [];
  report.changed = [];
  report.affected = [];
  report.tests = [];
  report.unverified = [];
  report.warnings = [];
  report.stats = { files: 1, symbols: 1, links: 1, ms: 1000, testsTotal: 1, testsTotalSource: "glob" };
  return report;
}

function affected(id, kind, overrides = {}) {
  return {
    id,
    parent: "src/lib/cart.ts#calculateTotal",
    symbol: id.split("#").pop() ?? id,
    file: id.split("#")[0] ?? "",
    line: 1,
    kind,
    language: "typescript",
    granularity: "symbol",
    distance: 1,
    risk: "med",
    confidence: "resolved",
    why: "calls calculateTotal",
    via: [],
    ...overrides,
  };
}

test("singular counts and a route name without parentheses", () => {
  const report = synthetic();
  report.changedFiles = ["src/api/route.ts"];
  report.affected = [
    affected("src/api/route.ts#legacy", "route", {
      symbol: "POST /api/legacy",
      file: "src/api/route.ts",
      line: 9,
      risk: "high",
      why: "registers legacy",
      via: ["POST /api/legacy"],
      viaAt: { file: "src/api/route.ts", line: 9 },
    }),
  ];
  report.tests = [
    {
      file: "src/api/route.test.ts",
      reason: "imports route.ts",
      confidence: "resolved",
      language: "typescript",
      command: "vitest run src/api/route.test.ts",
      validated: "none",
      sources: ["graph"],
    },
  ];
  const out = renderText(report, { color: false, top: 20 });
  assert.equal(out, golden("singular"));
  assert.ok(out.includes("1 file changed since HEAD~1"));
  assert.ok(out.includes("Blast radius: 1 symbol across 1 file   [typescript]"));
  assert.ok(out.includes("Tests to run: 1 of 1"));
  assert.ok(out.includes("1 file · 1 link · 1.0s"));
  assert.ok(out.includes("POST /api/legacy  src/api/route.ts:9  registers legacy"));
  assert.doesNotMatch(out, /POST \/api\/legacy\(\)/);
});

test("parentheses only for callable kinds", () => {
  const report = synthetic();
  report.affected = [
    affected("src/api/orders.ts#placeOrder", "function", { file: "src/api/orders.ts", line: 5, risk: "high" }),
    affected("src/hooks/useCart.ts#useCart", "hook", { file: "src/hooks/useCart.ts", line: 22, risk: "high" }),
    affected("src/server/app.js#legacy", "route", { symbol: "POST /api/legacy", file: "src/server/app.js", line: 9, risk: "high" }),
    affected("src/lib/cart.ts", "file", { file: "src/lib/cart.ts", line: 1, why: "imports cart.ts" }),
    affected("pkg:internal/api", "package", { symbol: "internal/api", file: "internal/api", line: 1, granularity: "package", why: "package of the affected symbol Checkout" }),
    affected("components/OrderSummary.tsx#OrderSummary", "component", { file: "components/OrderSummary.tsx", line: 30, distance: 2 }),
    affected("shop/cart.py#Cart.total", "method", { file: "shop/cart.py", line: 54, distance: 2 }),
    affected("shop/cart.py#Cart", "class", { file: "shop/cart.py", line: 13, risk: "low", confidence: "name-match" }),
  ];
  report.stats = { files: 9, symbols: 20, links: 31, ms: 2100, testsTotal: 7, testsTotalSource: "glob" };
  const out = renderText(report, { color: false, top: 20 });
  assert.equal(out, golden("node-kinds"));
  for (const name of ["placeOrder()", "useCart()", "OrderSummary()", "Cart.total()"]) {
    assert.ok(out.includes(name), name);
  }
  const symbolCells = out
    .split("\n")
    .filter((line) => /^  (HIGH|MED|LOW)  /.test(line))
    .map((line) => line.slice(8).trim().split(/\s{2,}/)[0]);
  for (const name of ["POST /api/legacy()", "src/lib/cart.ts()", "internal/api()", "Cart()"]) {
    assert.ok(!symbolCells.includes(name), name);
  }
});

test("singular package counts", () => {
  const report = synthetic();
  report.affected = [
    affected("pkg:internal/api", "package", {
      symbol: "internal/api",
      file: "internal/api",
      line: 1,
      granularity: "package",
      risk: "high",
      why: "package of the affected symbol Checkout",
    }),
  ];
  report.tests = [
    {
      file: "./internal/api",
      reason: "imports internal/cart",
      confidence: "resolved",
      language: "typescript",
      command: "go test ./internal/api",
      validated: "none",
      sources: ["graph"],
    },
  ];
  const out = renderText(report, { color: false, top: 20 });
  assert.ok(out.includes("Blast radius: 1 package across 1 module   [typescript]"));
  assert.ok(out.includes("Tests to run: 1 package of 1"));
  assert.ok(out.includes("internal/api  internal/api:1"));
});

test("confidence labels and headers follow C5", () => {
  const out = renderText(sample("py"), { color: false, top: 20 });
  assert.ok(out.includes("fixture cart_service (conftest)  inferred"));
  assert.ok(out.includes("Blast radius: 5 symbols across 5 files   [python]"));
  const go = renderText(sample("go"), { color: false, top: 20 });
  assert.ok(go.includes("Blast radius: 4 packages across 2 modules   [go]"));
  assert.ok(go.includes("Tests to run: 3 packages of 41"));
});
