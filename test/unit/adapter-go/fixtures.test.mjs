import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createGoAdapter } from "../../../dist/adapters/go/index.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";

const FIXTURES = fileURLToPath(new URL("../../fixtures", import.meta.url));
// The degraded CI job sets BLASTRADIUS_GO to a missing path; these fixtures need a real compiler.
const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";
const CACHE = mkdtempSync(path.join(tmpdir(), "blastradius-wp14-fixtures "));
after(() => rmSync(CACHE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

function goFiles(dir, out = [], root = dir) {
  for (const name of readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    if (statSync(abs).isDirectory()) goFiles(abs, out, root);
    else if (name.endsWith(".go")) {
      out.push({ path: path.relative(root, abs).split(path.sep).join("/"), abs, hash: "test" });
    }
  }
  return out;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const edgeKey = (edge) => [edge.from, edge.to, edge.kind, edge.confidence, edge.file, edge.line].join("|");
const edgeFields = (edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, confidence: edge.confidence, file: edge.file, line: edge.line });

async function graphFor(name) {
  const root = path.join(FIXTURES, name);
  const files = goFiles(root);
  const warnings = [];
  const ctx = { root, cacheDir: CACHE, runnerGateOpen: false, warn: (message) => warnings.push(message) };
  const adapter = createGoAdapter(process.env, { cacheDir: CACHE });
  const module = await adapter.moduleGraph(files, ctx);
  const symbol = await adapter.resolveUses(["internal/cart/cart.go#Total"], files, ctx);
  const nodes = new Map([...module.nodes, ...symbol.nodes].map((node) => [node.id, node]));
  const edges = new Map([...module.edges, ...symbol.edges].map((edge) => [edgeKey(edge), edge]));
  const entries = [...nodes.values()]
    .filter((node) => node.entry)
    .map((node) => ({ id: node.id, ...node.entry }));
  return {
    warnings,
    nodes,
    edges,
    entries,
    unverified: symbol.unverified,
    expected: JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8")),
  };
}

for (const name of ["go-basic", "go-checkout"]) {
  test(`${name}: nodes, edges, entries and unverified match expected.json exactly`, { skip: goSkip }, async () => {
    const { nodes, edges, entries, unverified, expected, warnings } = await graphFor(name);
    assert.deepEqual(warnings, [], "toolchain fixtures must not degrade");

    // Nodes: compare exactly the fields the answer key asserts, including `kind`
    // (interface vs type vs variable) and `exported: false` on test nodes.
    const gotNodes = [...nodes.values()]
      .map((node) => {
        const shape = expected.nodes.find((want) => want.id === node.id);
        assert.ok(shape, `unexpected node ${node.id}`);
        const projected = {};
        for (const field of Object.keys(shape)) projected[field] = node[field];
        return projected;
      })
      .sort((a, b) => cmp(a.id, b.id));
    const wantNodes = expected.nodes.slice().sort((a, b) => cmp(a.id, b.id));
    assert.deepEqual(gotNodes, wantNodes, "nodes");

    const gotEdges = [...edges.values()].map(edgeFields).sort((a, b) => cmp(edgeKey(a), edgeKey(b)));
    const wantEdges = expected.edges.slice().sort((a, b) => cmp(edgeKey(a), edgeKey(b)));
    assert.deepEqual(gotEdges, wantEdges, "edges (from, to, kind, confidence, file, line)");

    const gotEntries = entries.slice().sort((a, b) => cmp(a.id, b.id));
    const wantEntries = expected.entries.slice().sort((a, b) => cmp(a.id, b.id));
    assert.deepEqual(gotEntries, wantEntries, "entries");

    assert.equal(unverified.length, expected.unverified.length, "unverified count");
    for (const want of expected.unverified) {
      const match = unverified.find((item) =>
        item.file === want.file && item.line === want.line &&
        item.reason.toLowerCase().includes(want.reasonContains.toLowerCase()),
      );
      assert.ok(match, `missing unverified ${JSON.stringify(want)}; got ${JSON.stringify(unverified)}`);
    }
  });

  test(`${name}: package imports edge uses the first production file that imports it`, { skip: goSkip }, async () => {
    const { edges, expected } = await graphFor(name);
    for (const want of expected.edges.filter((edge) => edge.kind === "imports")) {
      const got = edges.get(edgeKey({ ...want, from: want.from, to: want.to }));
      assert.ok(got, `missing imports edge ${want.from} -> ${want.to}`);
      assert.equal(got.file, want.file);
      assert.equal(got.line, want.line);
      assert.doesNotMatch(got.file, /_test\.go$/, "production file, not a test file");
    }
  });
}

test("both granularities: package nodes coexist with symbol nodes and never rename a package as a function", { skip: goSkip }, async () => {
  const { nodes } = await graphFor("go-checkout");
  assert.equal(nodes.get("pkg:internal/cart").kind, "package");
  assert.equal(nodes.get("internal/cart/cart.go#Total").kind, "function");
  assert.equal(nodes.get("pkg:internal/cart").granularity, "package");
  assert.equal(nodes.get("internal/cart/cart.go#Total").granularity, "symbol");
});
