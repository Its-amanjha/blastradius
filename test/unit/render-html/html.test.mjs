import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { renderHtml } = await import(
  new URL("../../../dist/render/html.js", import.meta.url).href
);

function readReport(name) {
  return JSON.parse(
    readFileSync(
      new URL(`../../../test/samples/report-${name}.json`, import.meta.url),
      "utf8",
    ),
  );
}

const SAMPLES = ["ts", "py", "go"].map((name) => [name, readReport(name)]);
const { largeReport } = await import(new URL("../render-text/large-report.mjs", import.meta.url).href);

test("every sample renders fully offline with no external asset reference", () => {
  for (const [name, report] of SAMPLES) {
    const html = renderHtml(report);
    assert.doesNotMatch(html, /https?:\/\//i, `${name}: URL in output`);
    assert.doesNotMatch(html, /<script\s+src/i, `${name}: external script`);
    assert.doesNotMatch(html, /<link\b/i, `${name}: link element`);
    assert.doesNotMatch(html, /url\(\s*['"]?https?:/i, `${name}: remote url()`);
    assert.equal(
      (html.match(/<script\b/g) ?? []).length,
      1,
      `${name}: expected exactly one inline script`,
    );
    assert.match(html, /navigator\.clipboard/, `${name}: copy helper missing`);
  }
});

test("headline, affected symbols, test commands and unverified items are present", () => {
  for (const [name, report] of SAMPLES) {
    const html = renderHtml(report);
    assert.match(html, /You changed /, `${name}: headline missing`);
    assert.ok(
      html.includes(
        `${report.affected.length} depend on it, ${report.tests.length} tests cover it, ${report.unverified.length} unproven`,
      ),
      `${name}: headline counts missing`,
    );
    for (const item of report.affected) {
      assert.ok(
        html.includes(item.symbol.replaceAll("&", "&amp;")),
        `${name}: affected symbol ${item.symbol} missing`,
      );
    }
    for (const item of report.tests) {
      assert.ok(
        html.includes(item.command.replaceAll("&", "&amp;")),
        `${name}: command ${item.command} missing`,
      );
    }
    for (const item of report.unverified) {
      assert.ok(
        html.includes(item.reason.replaceAll("&", "&amp;")),
        `${name}: unverified reason ${item.reason} missing`,
      );
    }
  }
});

test("the TS sample matches the expected headline exactly", () => {
  const html = renderHtml(readReport("ts"));
  assert.ok(
    html.includes(
      "You changed calculateTotal() in src/lib/cart.ts — 5 depend on it, 3 tests cover it, 2 unproven",
    ),
  );
});

test("rendering the same report twice is byte-identical", () => {
  for (const [name, report] of SAMPLES) {
    assert.equal(renderHtml(report), renderHtml(report), `${name}: not deterministic`);
    // The input is not mutated.
    assert.equal(renderHtml(report), renderHtml(structuredClone(report)));
  }
});

test("report strings are escaped in text and attribute context (XSS)", () => {
  const report = readReport("ts");
  const payload = "<img src=x onerror=alert(1)>";
  report.changed[0].symbol = payload;
  report.affected[0].symbol = payload;
  report.affected[0].why = `calls ${payload}`;
  report.tests[0].file = `${payload}.test.ts`;
  report.tests[0].command = `echo "<script>alert(1)</script>"`;
  report.unverified[0].reason = `${payload} " onmouseover="alert(2)`;

  const html = renderHtml(report);

  assert.ok(!html.includes("<img"), "raw <img> leaked into the output");
  assert.ok(
    html.includes("&lt;img src=x onerror=alert(1)&gt;"),
    "payload was not escaped as text",
  );
  assert.ok(
    !html.includes("<script>alert(1)</script>"),
    "raw script from report data leaked into the output",
  );
  assert.ok(
    !html.includes('onmouseover="alert(2)'),
    "attribute breakout: quotes were not escaped",
  );
  assert.ok(
    html.includes('onmouseover=&quot;alert(2)'),
    "quotes should be escaped in attribute values",
  );
  assert.equal(
    (html.match(/<script\b/g) ?? []).length,
    1,
    "report data must not add another script element",
  );
});

function generated(count, distance, offset = 0) {
  return Array.from({ length: count }, (_, i) => {
    const index = i + offset;
    const id = `src/generated/n${String(index).padStart(3, "0")}.ts#sym${String(index).padStart(3, "0")}`;
    return {
      id,
      parent: "src/lib/cart.ts#calculateTotal",
      symbol: `sym${String(index).padStart(3, "0")}`,
      file: `src/generated/n${String(index).padStart(3, "0")}.ts`,
      line: index + 1,
      kind: "function",
      language: "typescript",
      granularity: "symbol",
      distance,
      risk: "high",
      confidence: "resolved",
      why: "calls calculateTotal",
      via: [],
    };
  });
}

test("the chart caps each ring at 12 nodes and labels the ring with its real size", () => {
  const report = readReport("ts");
  report.affected = [...generated(25, 1), ...generated(50, 2, 100)];
  const html = renderHtml(report);
  assert.equal((html.match(/<g class="node /g) ?? []).length, 25, "12 per ring plus the changed centre");
  assert.match(html, /1 HOP AWAY · 12 OF 25/);
  assert.match(html, /2 HOPS AWAY · 12 OF 50/);
  assert.ok(html.includes("Showing 24 of 75 affected nodes — 51 hidden"), "hidden-node notice missing");
});

test("the chart never draws more than 60 affected nodes in total", () => {
  const report = readReport("ts");
  report.affected = [1, 2, 3, 4, 5, 6].flatMap((d) => generated(12, d, d * 100));
  const html = renderHtml(report);
  assert.equal((html.match(/<g class="node /g) ?? []).length, 61, "60 affected nodes plus the changed centre");
  assert.ok(html.includes("Showing 60 of 72 affected nodes — 12 hidden"), "hidden-node notice missing");
  assert.match(html, /class="chart-scroll dense"/, "dense chart must scroll");
  assert.match(html, /<svg class="chart"[^>]*style="min-width:\d+px"/, "dense chart must keep a readable natural width");
  assert.match(html, /scroll to pan/, "dense chart must explain how to navigate");
});

test("a crowded ring is capped and explained", () => {
  const report = readReport("ts");
  report.affected = Array.from({ length: 80 }, (_, index) => {
    const id = `src/generated/n${String(index).padStart(2, "0")}.ts#sym${String(index).padStart(2, "0")}`;
    return {
      id,
      parent: "src/lib/cart.ts#calculateTotal",
      symbol: `sym${String(index).padStart(2, "0")}`,
      file: `src/generated/n${String(index).padStart(2, "0")}.ts`,
      line: index + 1,
      kind: "function",
      language: "typescript",
      granularity: "symbol",
      distance: 1,
      risk: "high",
      confidence: "resolved",
      why: "calls calculateTotal",
      via: [],
    };
  });

  const html = renderHtml(report);
  assert.ok(
    html.includes("Showing 12 of 80 affected nodes — 68 hidden"),
    "hidden-node notice missing",
  );
  assert.equal(
    (html.match(/<g class="node /g) ?? []).length,
    13,
    "expected 12 affected nodes plus the changed centre",
  );
  assert.match(html, /1 HOP AWAY · 12 OF 80/);
  assert.doesNotMatch(html, /class="chart-scroll dense"/, "a capped ring fits without scrolling");
});

test("light/dark themes, narrow layout and copy buttons are present", () => {
  const html = renderHtml(readReport("ts"));
  assert.match(html, /prefers-color-scheme:\s*light/);
  assert.match(html, /@media\s*\(max-width:520px\)/);
  assert.match(html, /<button class="copy" type="button" data-copy="/);
  assert.match(html, /<code class="cmd">/);
});

test("long test lists collapse behind one Run all copy box", () => {
  const html = renderHtml(largeReport());
  assert.match(html, /data-copy="br test"/, "one command for the whole selected set");
  assert.equal(
    (html.match(/class="copy" type="button" data-copy=/g) ?? []).length,
    21,
    "20 visible test boxes plus the Run all box",
  );
  assert.match(html, /<details class="more-tests"><summary>10 more tests — show all<\/summary>/);
  assert.match(html, /tag t-coverage/, "coverage tag in the visible tests");
  assert.match(html, /covers pkgs\/core\/src\/toDate\/index\.ts:49/, "coverage reason");
});

test("a coverage-only test is labelled without changing its confidence", () => {
  const report = readReport("ts");
  report.tests = [
    {
      file: "tests/test_cart.py",
      reason: "covers src/lib/cart.ts:18",
      confidence: "inferred",
      language: "typescript",
      command: "pytest tests/test_cart.py",
      validated: "none",
      sources: ["coverage"],
    },
  ];
  const html = renderHtml(report);
  assert.match(html, /<span class="tag t-coverage">coverage<\/span>/);
  assert.match(html, /covers src\/lib\/cart\.ts:18 — inferred/);
});
