import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderText } from "../../../dist/render/text.js";
import { largeReport } from "./large-report.mjs";

function golden(name) {
  return readFileSync(new URL(`./golden/${name}.txt`, import.meta.url), "utf8");
}

test("a large result matches the wide golden", () => {
  assert.equal(renderText(largeReport(), { color: false, top: 20 }), golden("wide"));
});

test("a large result caps all three lists and stays within 100 columns", () => {
  const out = renderText(largeReport(), { color: false, top: 20 });
  const lines = out.split("\n");
  assert.ok(lines.every((line) => line.length <= 100), `longest ${Math.max(...lines.map((l) => l.length))}`);
  assert.equal(lines.filter((line) => /^  (HIGH|MED|LOW)  /.test(line)).length, 20);
  assert.equal(lines.filter((line) => line === "  … and 10 more").length, 2);
  assert.ok(lines.includes("  … and 10 more. Run them all: br test"));
  assert.ok(out.includes("Can't prove (30)"));
  assert.ok(out.includes("index.ts:123"));
  assert.ok(lines.some((line) => line.includes("…") && line.includes("worker.ts:50")));
});

test("top 0 or a negative top prints every entry", () => {
  const report = largeReport();
  for (const top of [0, -1]) {
    const lines = renderText(report, { color: false, top }).split("\n");
    assert.equal(lines.filter((line) => /^  (HIGH|MED|LOW)  /.test(line)).length, 30, `affected at top ${top}`);
    assert.equal(lines.filter((line) => line.includes(".ts  ")).length, 30, `tests at top ${top}`);
    assert.equal(lines.filter((line) => line.includes("worker.ts:")).length, 30, `unverified at top ${top}`);
    assert.ok(!lines.some((line) => line.includes("… and ")), `no cap line at top ${top}`);
  }
});

test("coverage-only tests show their reason and a coverage label", () => {
  const lines = renderText(largeReport(), { color: false, top: 20 }).split("\n");
  const line = lines.find((entry) => entry.includes("covers pkgs/core/src/toDate"));
  assert.ok(line, "coverage reason missing");
  assert.match(line, /proven coverage$/);
});
