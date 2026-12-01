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

test("a large result caps both lists and stays within 100 columns", () => {
  const report = largeReport();
  const out = renderText(report, { color: false, top: 20 });
  const lines = out.split("\n");
  assert.ok(lines.every((line) => line.length <= 100), `longest ${Math.max(...lines.map((l) => l.length))}`);
  assert.equal(lines.filter((line) => /^  (HIGH|MED|LOW)  /.test(line)).length, 20);
  assert.equal(lines.filter((line) => line === "  … and 10 more").length, 2);
  assert.ok(out.includes("Can't prove (30)"));
  assert.ok(out.includes("…/index.ts:123") || out.includes("index.ts:123"));
  assert.ok(lines.some((line) => line.includes("…") && line.includes("worker.ts:50")));
});
