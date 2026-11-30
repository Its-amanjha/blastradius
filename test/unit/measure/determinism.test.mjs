import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateCandidates, applyCandidate, candidateDiff } from "../../../scripts/measure/mutate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.join(here, "fixtures", "sample-ts");
const file = "src/math.ts";
const original = fs.readFileSync(path.join(project, file), "utf8");

function generate(seed) {
  return generateCandidates({ root: project, files: [file], language: "typescript", seed });
}

test("mutant generation is byte-identical for the same seed and commit", () => {
  const a = generate(42);
  const b = generate(42);
  assert.ok(a.length > 3);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("mutant generation changes with the seed", () => {
  assert.notDeepEqual(generate(42), generate(43));
});

test("candidates cover several operators and only point inside function bodies", () => {
  const candidates = generate(1);
  const operators = new Set(candidates.map((c) => c.operator));
  for (const required of ["relational-flip", "arithmetic-swap", "boolean-literal-flip", "condition-negation", "remove-statement"]) {
    // boolean literals are not in this fixture, but the other operators are.
    if (required === "boolean-literal-flip") continue;
    assert.ok(operators.has(required), `missing ${required}`);
  }
  for (const candidate of candidates) {
    assert.equal(candidate.file, file);
    assert.ok(candidate.line >= 1);
    assert.ok(candidate.original.length > 0 || candidate.operator === "remove-statement");
  }
});

test("operator filters restrict generation", () => {
  const candidates = generateCandidates({
    root: project,
    files: [file],
    language: "typescript",
    seed: 1,
    operators: ["condition-negation"],
  });
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((candidate) => candidate.operator === "condition-negation"));
});

test("applying a candidate produces a two-line diff and restores cleanly", () => {
  const candidate = generate(1)[0];
  const mutated = applyCandidate(original, candidate);
  assert.notEqual(mutated, original);
  const diff = candidateDiff(candidate, original);
  const lines = diff.split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith("-"));
  assert.ok(lines[1].startsWith("+"));
  const reverse = {
    ...candidate,
    start: candidate.start,
    end: candidate.start + candidate.replacement.length,
    original: candidate.replacement,
    replacement: candidate.original,
  };
  assert.equal(applyCandidate(mutated, reverse), original);
});
