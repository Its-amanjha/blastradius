import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderJson } from "../../../dist/render/json.js";
import { AJV_MISSING, loadAjv } from "./ajv.mjs";

const schema = JSON.parse(
  readFileSync(new URL("../../../schema/report.schema.json", import.meta.url), "utf8"),
);

function sample(language) {
  return JSON.parse(
    readFileSync(new URL(`../../samples/report-${language}.json`, import.meta.url), "utf8"),
  );
}

const ajv = await loadAjv();
const skip = ajv ? false : AJV_MISSING;
const validate = ajv ? ajv.compile(schema) : null;

function assertValid(report, message) {
  const ok = validate(report);
  assert.ok(ok, `${message}\n${JSON.stringify(validate.errors, null, 2)}`);
}

function assertInvalid(report, message, keyword, instancePath) {
  const ok = validate(report);
  assert.equal(ok, false, `${message} — expected the schema to reject this report`);
  const hit = (validate.errors ?? []).some(
    (e) => (keyword === undefined || e.keyword === keyword) &&
           (instancePath === undefined || e.instancePath === instancePath),
  );
  assert.ok(
    hit,
    `${message}\nerrors: ${JSON.stringify(validate.errors, null, 2)}`,
  );
}

// --- acceptance: every sample validates -----------------------------------------------

for (const language of ["ts", "py", "go"]) {
  test(`test/samples/report-${language}.json validates against schema/report.schema.json`, { skip }, () => {
    assertValid(sample(language), `report-${language}.json must validate`);
  });
}

// --- acceptance: rendered output validates too ----------------------------------------

for (const language of ["ts", "py", "go"]) {
  test(`renderJson(sample ${language}) output validates against the schema`, { skip }, () => {
    assertValid(JSON.parse(renderJson(sample(language))), `rendered report-${language} must validate`);
  });
}

// --- conditional rule (decided 2026-11-30) --------------------------------------------

test("validatedReason on a validated: 'list' entry is rejected", { skip }, () => {
  const report = sample("ts");
  report.tests[0].validated = "list";
  report.tests[0].validatedReason = "runner list mode failed";
  assertInvalid(report, "validatedReason must not appear unless validated is 'none'", "not");
});

test("validatedReason on a validated: 'collected' entry is rejected", { skip }, () => {
  const report = sample("py");
  report.tests[0].validated = "collected";
  report.tests[0].validatedReason = "collect-only failed";
  assertInvalid(report, "collected must not carry validatedReason", "not");
});

test("validatedReason with validated: 'none' is allowed (the enforceable half)", { skip }, () => {
  const report = sample("go");
  report.tests[0].validated = "none";
  report.tests[0].validatedReason = "go test -list build failed, cold module cache";
  assertValid(report, "validated: none + validatedReason must validate");
});

test("validatedReason with validated: 'none' and no reason still validates", { skip }, () => {
  assertValid(sample("ts"), "no-check-attempted entries omit validatedReason");
});

test("`validated` is required on every tests entry", { skip }, () => {
  const report = sample("ts");
  delete report.tests[0].validated;
  assertInvalid(report, "a tests entry without validated is rejected", "required", "/tests/0");
});

// --- acceptance: negative cases --------------------------------------------------------

test("an absolute Windows path in `file` is rejected", { skip }, () => {
  const report = sample("ts");
  report.changed[0].file = "E:\\blastradius\\src\\lib\\cart.ts";
  assertInvalid(report, "backslashes and a drive letter are not a project-relative path", "pattern", "/changed/0/file");
});

test("an absolute posix-style Windows path in `file` is rejected", { skip }, () => {
  const report = sample("py");
  report.affected[0].file = "C:/proj/src/api/orders.ts";
  assertInvalid(report, "a drive letter makes the path absolute", "pattern", "/affected/0/file");
});

test("a leading '/' path in `file` is rejected", { skip }, () => {
  const report = sample("go");
  report.tests[0].file = "/internal/cart";
  assertInvalid(report, "paths are relative to the analysed root", "pattern", "/tests/0/file");
});

test("an unknown `risk` value is rejected", { skip }, () => {
  const report = sample("ts");
  report.affected[0].risk = "critical";
  assertInvalid(report, "risk is high | med | low", "enum", "/affected/0/risk");
});

test("an unknown `kind` value is rejected", { skip }, () => {
  const report = sample("ts");
  report.changed[0].kind = "function2";
  assertInvalid(report, "kind is the model.ts NodeKind enum", "enum", "/changed/0/kind");
});

test("an unknown `testsTotalSource` value is rejected", { skip }, () => {
  const report = sample("py");
  report.stats.testsTotalSource = "count";
  assertInvalid(report, "testsTotalSource is list | collected | glob", "enum", "/stats/testsTotalSource");
});

test("an unknown top-level property is rejected (additionalProperties: false)", { skip }, () => {
  const report = sample("ts");
  report.extraneous = 1;
  assertInvalid(report, "the Report object is closed", "additionalProperties");
});

test("a nested unknown property is rejected", { skip }, () => {
  const report = sample("ts");
  report.affected[0].comment = "why not";
  assertInvalid(report, "affected entries are closed", "additionalProperties");
});
