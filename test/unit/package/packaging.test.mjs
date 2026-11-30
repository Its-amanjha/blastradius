import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { HELPER_PATH } from "../../../dist/adapters/python/facts.js";
import { helperDir } from "../../../dist/adapters/go/brgo.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));

/**
 * The subset of npm's `files` semantics this package uses: a plain path covers that
 * file and everything under it, `*` stays inside one path segment, and a `!` entry
 * removes earlier matches. scripts/package-check.mjs is the authority on the real
 * tarball; this file keeps a regression in the field from needing a full pack.
 */
function matches(rel, pattern) {
  const base = pattern.replace(/\/+$/, "");
  if (!base.includes("*")) return rel === base || rel.startsWith(`${base}/`);
  const body = base
    .split("*")
    .map(part => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${body}$`).test(rel);
}

function included(rel) {
  let kept = false;
  for (const pattern of manifest.files ?? []) {
    if (pattern.startsWith("!")) {
      if (matches(rel, pattern.slice(1))) kept = false;
    } else if (matches(rel, pattern)) kept = true;
  }
  return kept;
}

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

const relativeToRepo = abs => path.relative(repo, abs).split(path.sep).join("/");

test("the tarball ships the compiled CLI and every file next to it", () => {
  const built = walk(path.join(repo, "dist"));
  assert.ok(built.length > 0, "dist/ is empty: run the build first");
  const missing = built.filter(rel => !included(`dist/${rel}`));
  assert.deepEqual(missing, [], `dist files left out of the package: ${missing.slice(0, 5).join(", ")}`);
});

test("the python helper the adapter loads is shipped", () => {
  assert.ok(existsSync(HELPER_PATH), `adapter helper path does not exist: ${HELPER_PATH}`);
  const rel = relativeToRepo(HELPER_PATH);
  assert.equal(rel, "helpers/py/br_ast.py");
  assert.ok(included(rel), `${rel} is not in package.json files`);
});

test("the go helper sources the adapter compiles are shipped, without its tests", () => {
  const dir = helperDir();
  assert.ok(existsSync(path.join(dir, "go.mod")), `adapter helper dir does not exist: ${dir}`);
  const sources = walk(dir).filter(rel => rel.endsWith(".go") && !rel.endsWith("_test.go") && !rel.startsWith("testdata/"));
  assert.ok(sources.length > 0, "no go sources found");
  for (const rel of [...sources, "go.mod"]) {
    assert.ok(included(`helpers/go/${rel}`), `helpers/go/${rel} is not in package.json files`);
  }
  for (const rel of walk(dir).filter(entry => entry.endsWith("_test.go"))) {
    assert.equal(included(`helpers/go/${rel}`), false, `test file would ship: helpers/go/${rel}`);
  }
  for (const rel of walk(dir).filter(entry => entry.startsWith("testdata/"))) {
    assert.equal(included(`helpers/go/${rel}`), false, `testdata would ship: helpers/go/${rel}`);
  }
});

test("the report schema and the readme ship", () => {
  for (const rel of ["schema/report.schema.json", "README.md"]) {
    assert.ok(existsSync(path.join(repo, ...rel.split("/"))), `${rel} is missing from the repo`);
    assert.ok(included(rel), `${rel} is not in package.json files`);
  }
});

test("tests, fixtures, sources and planning notes never ship", () => {
  const excluded = [
    "test/unit/package/packaging.test.mjs",
    "test/fixtures/ts-checkout/src/lib/cart.ts",
    "src/cli.ts",
    "src/core/analyze.ts",
    "tsconfig.json",
    "package-lock.json",
    "scripts/package-check.mjs",
    "docs/CONTRACTS.md",
    "docs/agents/reports/notes.md",
    "docs/agents/briefs/brief.md",
    ".github/workflows/ci.yml",
    "helpers/py/tests/test_br_ast.py",
    "helpers/go/README.md",
    "helpers/py/README.md",
  ];
  for (const rel of excluded) assert.equal(included(rel), false, `would ship: ${rel}`);
});

test("both binstubs point at a runnable file inside the package", () => {
  assert.deepEqual(Object.keys(manifest.bin ?? {}).sort(), ["blastradius", "br"]);
  for (const [name, target] of Object.entries(manifest.bin)) {
    const rel = target.replace(/^\.\//, "");
    assert.ok(included(rel), `${name} points at ${target}, which is not in the package`);
    const file = path.join(repo, ...rel.split("/"));
    assert.ok(existsSync(file), `${name} points at a missing file: ${file}`);
    assert.match(readFileSync(file, "utf8").split(/\r?\n/)[0], /^#!.*\bnode\b/, `${name} has no node shebang`);
  }
});

test("the engines floor is a node version the tool can run on", () => {
  const floor = /^>=\s*(\d+)/.exec(manifest.engines?.node ?? "");
  assert.ok(floor, `engines.node should be a ">=N" range, got ${JSON.stringify(manifest.engines?.node)}`);
  assert.ok(Number(floor[1]) >= 20, `engines.node floor ${floor[1]} is below 20`);
});
