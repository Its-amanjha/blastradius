import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderJson } from "../../../dist/render/json.js";

const schema = JSON.parse(
  readFileSync(new URL("../../../schema/report.schema.json", import.meta.url), "utf8"),
);

function sample(language) {
  return JSON.parse(
    readFileSync(new URL(`../../samples/report-${language}.json`, import.meta.url), "utf8"),
  );
}

/** Schema key order, as documented in schema/report.schema.json. */
function schemaKeys(def) {
  return Object.keys(schema.$defs[def].properties);
}

function assertKeyOrder(obj, expected, where) {
  const keys = Object.keys(obj);
  const allowed = expected.filter((k) => k in obj);
  assert.deepEqual(keys, allowed, `${where}: key order must follow the schema (${keys.join(", ")})`);
}

// --- key order ------------------------------------------------------------------------

test("top-level keys follow the schema property order", () => {
  const out = JSON.parse(renderJson(sample("ts")));
  assert.deepEqual(Object.keys(out), Object.keys(schema.properties));
});

test("nested keys follow the schema property order", () => {
  const out = JSON.parse(renderJson(sample("ts")));
  assertKeyOrder(out.source, schemaKeys("source"), "source");
  assertKeyOrder(out.stats, schemaKeys("stats"), "stats");
  assertKeyOrder(out.changed[0], schemaKeys("changedSymbol"), "changed[0]");
  assertKeyOrder(out.affected[0], schemaKeys("affectedEntry"), "affected[0]");
  assertKeyOrder(out.tests[0], schemaKeys("testEntry"), "tests[0]");
  assertKeyOrder(out.unverified[0], schemaKeys("unverifiedEntry"), "unverified[0]");
  assertKeyOrder(out.affected[0].viaAt, ["file", "line"], "affected[0].viaAt");
});

test("optional fields keep their schema position when present", () => {
  const report = sample("ts");
  report.affected[0].viaAt = { file: "route.ts", line: 9 };
  report.tests[0].validated = "none";
  report.tests[0].validatedReason = "go test -list build failed";
  report.tests[0].note = "requires a running app";
  const out = JSON.parse(renderJson(report));
  assertKeyOrder(out.affected[0], schemaKeys("affectedEntry"), "affected[0]");
  assertKeyOrder(out.tests[0], schemaKeys("testEntry"), "tests[0]");
  assert.deepEqual(Object.keys(out.affected[0].viaAt), ["file", "line"]);
});

// --- formatting -----------------------------------------------------------------------

test("2-space indent and exactly one trailing newline", () => {
  const out = renderJson(sample("ts"));
  assert.ok(out.endsWith("}\n"), "output ends with a newline after the closing brace");
  assert.ok(!out.endsWith("\n\n"), "no blank line at the end");
  const lines = out.split("\n");
  assert.equal(lines[0], "{");
  assert.equal(lines[1], '  "tool": "blastradius",');
  assert.equal(lines[2], '  "version": "0.1.0",');
  // every content line is indented in whole 2-space steps
  for (const line of lines.slice(1, -2)) {
    if (line.trim() === "") continue;
    const indent = line.match(/^ */)[0].length;
    assert.equal(indent % 2, 0, `odd indentation: ${JSON.stringify(line)}`);
  }
});

test("no ANSI escapes and no source contents", () => {
  const out = renderJson(sample("py"));
  assert.doesNotMatch(out, /\x1b\[/);
  for (const key of ["contents", "content", "snippet", "sourceText", "text"]) {
    assert.doesNotMatch(out, new RegExp(`"${key}"`), `no "${key}" key in JSON output`);
  }
});

test("no absolute path anywhere except source.root", () => {
  const out = renderJson(sample("ts"));
  const parsed = JSON.parse(out);
  const seen = [];
  (function walk(value, path) {
    if (typeof value === "string") {
      if (/^[A-Za-z]:[\\/]|^[\\/]/.test(value)) seen.push(`${path} = ${value}`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    }
  })(parsed, "$");
  assert.deepEqual(seen, ["$.source.root = C:/proj"], "only source.root may be absolute");
});

// --- sorting --------------------------------------------------------------------------

function changed(file, line, symbol) {
  return {
    id: `${file}#${symbol}`,
    file,
    line,
    symbol,
    kind: "function",
    language: "typescript",
    exported: true,
    changeType: "body",
    hunks: [[line, line + 2]],
  };
}

function affected({ id, file, line, distance, risk }) {
  return {
    id,
    parent: "src/lib/cart.ts#calculateTotal",
    symbol: id,
    file,
    line,
    kind: "function",
    language: "typescript",
    granularity: "symbol",
    distance,
    risk,
    confidence: "resolved",
    why: "calls calculateTotal",
    via: [],
  };
}

function testEntry(file) {
  return {
    file,
    reason: "imports cart.ts",
    confidence: "resolved",
    language: "typescript",
    command: `vitest run ${file}`,
    validated: "none",
    sources: ["graph"],
  };
}

function unverified(file, line, reason) {
  return { file, line, reason, language: "typescript" };
}

function synthetic() {
  return {
    tool: "blastradius",
    version: "0.1.0",
    source: { root: "C:/proj", sha: "a1b2c3d", dirty: true, ref: "HEAD", languages: ["typescript"] },
    changedFiles: ["src/z.ts", "src/a.ts", "src/m.ts"],
    changed: [changed("src/z.ts", 40, "zeta"), changed("src/a.ts", 5, "alpha"), changed("src/a.ts", 1, "first")],
    affected: [
      affected({ id: "n5", file: "src/z.ts", line: 9, distance: 1, risk: "low" }),
      affected({ id: "n4", file: "src/m.ts", line: 3, distance: 4, risk: "high" }),
      affected({ id: "n3", file: "src/m.ts", line: 3, distance: 2, risk: "high" }),
      affected({ id: "n2", file: "src/b.ts", line: 7, distance: 1, risk: "med" }),
      affected({ id: "n1", file: "src/a.ts", line: 2, distance: 1, risk: "high" }),
    ],
    tests: [testEntry("src/z.test.ts"), testEntry("src/a.test.ts"), testEntry("src/m.test.ts")],
    unverified: [
      unverified("src/z.ts", 9, "call via string key"),
      unverified("src/a.ts", 3, "getattr"),
      unverified("src/b.ts", undefined, "plain JS, no types"),
    ],
    warnings: ["second warning", "first warning"],
    stats: { files: 3, symbols: 10, links: 20, ms: 5, testsTotal: 3, testsTotalSource: "glob" },
  };
}

test("changed is sorted by file, then line", () => {
  const out = JSON.parse(renderJson(synthetic()));
  assert.deepEqual(
    out.changed.map((c) => `${c.file}:${c.line}`),
    ["src/a.ts:1", "src/a.ts:5", "src/z.ts:40"],
  );
});

test("affected is sorted by risk tier, then distance, then file and line", () => {
  const out = JSON.parse(renderJson(synthetic()));
  assert.deepEqual(
    out.affected.map((a) => `${a.risk} ${a.distance} ${a.file}:${a.line}`),
    [
      "high 1 src/a.ts:2",
      "high 2 src/m.ts:3",
      "high 4 src/m.ts:3",
      "med 1 src/b.ts:7",
      "low 1 src/z.ts:9",
    ],
  );
});

test("tests is sorted by file; unverified by file and line (whole-file first)", () => {
  const out = JSON.parse(renderJson(synthetic()));
  assert.deepEqual(out.tests.map((t) => t.file), ["src/a.test.ts", "src/m.test.ts", "src/z.test.ts"]);
  assert.deepEqual(
    out.unverified.map((u) => `${u.file}:${u.line ?? "-"}`),
    ["src/a.ts:3", "src/b.ts:-", "src/z.ts:9"],
  );
});

test("changedFiles, languages and warnings are sorted too", () => {
  const out = JSON.parse(renderJson(synthetic()));
  assert.deepEqual(out.changedFiles, ["src/a.ts", "src/m.ts", "src/z.ts"]);
  assert.deepEqual(out.warnings, ["first warning", "second warning"]);
  assert.deepEqual(out.source.languages, ["typescript"]);
});

// --- determinism ----------------------------------------------------------------------

/** Deterministic PRNG (mulberry32), so a failing shuffle is reproducible. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Shuffles every array in the report except numeric tuples (hunk ranges keep their meaning). */
function deepShuffle(value, random) {
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === "number")) return [...value];
    return shuffle(value.map((v) => deepShuffle(v, random)), random);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) out[key] = deepShuffle(value[key], random);
    return out;
  }
  return value;
}

for (const language of ["ts", "py", "go"]) {
  test(`renderJson is deterministic: shuffling sample ${language} gives the same bytes`, () => {
    const original = sample(language);
    const pristine = structuredClone(original);
    const expected = renderJson(original);
    for (const seed of [1, 2, 3, 42, 1337]) {
      const shuffled = deepShuffle(sample(language), rng(seed));
      assert.equal(renderJson(shuffled), expected, `seed ${seed} changed the bytes`);
    }
    // and the input itself was never touched
    assert.deepEqual(original, pristine, "renderJson must not mutate its input");
  });
}

test("renderJson does not mutate a frozen report", () => {
  function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      for (const key of Object.keys(value)) deepFreeze(value[key]);
      Object.freeze(value);
    }
    return value;
  }
  const frozen = deepFreeze(synthetic());
  const first = renderJson(frozen);
  const second = renderJson(frozen);
  assert.equal(first, second, "repeated renders of the same report are byte-identical");
});

test("renderJson is stable across runs of the same input", () => {
  assert.equal(renderJson(sample("go")), renderJson(sample("go")));
});
