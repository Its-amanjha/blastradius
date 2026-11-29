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

test("confidence labels and headers follow C5", () => {
  const out = renderText(sample("py"), { color: false, top: 20 });
  assert.ok(out.includes("fixture cart_service (conftest)  inferred"));
  assert.ok(out.includes("Blast radius: 5 symbols across 5 files   [python]"));
  const go = renderText(sample("go"), { color: false, top: 20 });
  assert.ok(go.includes("Blast radius: 4 packages across 2 modules   [go]"));
  assert.ok(go.includes("Tests to run: 3 packages of 41"));
});
