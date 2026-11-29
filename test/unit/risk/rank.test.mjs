import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphStore } from "../../../dist/core/graph.js";
import { reverseBfs } from "../../../dist/core/traverse.js";
import { rankAffected } from "../../../dist/core/risk.js";

function node(id, options = {}) {
  const result = {
    id,
    kind: options.kind ?? "function",
    name: options.name ?? id.split("#").pop() ?? id,
    language: "x",
    file: options.file ?? id.split("#")[0] ?? "",
    line: options.line ?? 1,
    exported: options.exported ?? true,
    granularity: options.granularity ?? "symbol",
  };
  if (options.entry !== undefined) {
    result.entry = {
      kind: "handler",
      label: options.entry,
      file: options.entryFile ?? result.file,
      line: options.entryLine ?? result.line,
    };
  }
  return result;
}

function edge(from, to, kind = "calls", confidence = "resolved", line = 1) {
  return { from, to, kind, confidence, file: from.split("#")[0] ?? "", line };
}

function storeOf(nodes, edges) {
  const store = new GraphStore();
  store.add({ nodes, edges, unverified: [] });
  return store;
}

function reachedFrom(store, starts) {
  return reverseBfs(store, starts, { kinds: ["calls", "references", "imports", "tests"] }).reached;
}

function rank(store, reached, changed = []) {
  return rankAffected({
    store,
    changed,
    reached,
    isTestNode: (n) => n.kind === "test" || n.isTest === true,
  });
}

test("an entry 2 hops away ranks high; 3 hops away ranks med", () => {
  const store = storeOf(
    [
      node("f.ts#changed", { name: "changed" }),
      node("f.ts#a", { name: "a" }),
      node("f.ts#b", { name: "b" }),
      node("f.ts#x", { name: "x" }),
      node("f.ts#e", { name: "e", entry: "nearest" }),
    ],
    [
      edge("f.ts#a", "f.ts#changed"),
      edge("f.ts#b", "f.ts#a"),
      edge("f.ts#x", "f.ts#b"),
      edge("f.ts#e", "f.ts#x"),
    ],
  );
  const { affected } = rank(store, reachedFrom(store, ["f.ts#changed"]));
  const byId = new Map(affected.map((item) => [item.id, item]));
  assert.equal(byId.get("f.ts#a").risk, "med");
  assert.equal(byId.get("f.ts#b").risk, "high");
  assert.equal(byId.get("f.ts#x").risk, "high");
  assert.deepEqual(byId.get("f.ts#b").via, ["nearest"]);
  assert.deepEqual(byId.get("f.ts#a").via, []);
});

test("a node that is itself an entry ranks high with its own label", () => {
  const store = storeOf(
    [node("f.ts#changed", { name: "changed" }), node("f.ts#a", { name: "a", entry: "self" })],
    [edge("f.ts#a", "f.ts#changed")],
  );
  const { affected } = rank(store, reachedFrom(store, ["f.ts#changed"]));
  assert.equal(affected[0].risk, "high");
  assert.deepEqual(affected[0].via, ["self"]);
  assert.deepEqual(affected[0].viaAt, { file: "f.ts", line: 1 });
});

test("a name-match path is low even when an entry is one hop away", () => {
  const store = storeOf(
    [
      node("f.ts#changed", { name: "changed" }),
      node("f.ts#a", { name: "a" }),
      node("f.ts#e", { name: "e", entry: "near" }),
    ],
    [edge("f.ts#a", "f.ts#changed", "calls", "name-match"), edge("f.ts#e", "f.ts#a")],
  );
  const { affected } = rank(store, reachedFrom(store, ["f.ts#changed"]));
  assert.equal(affected[0].risk, "low");
  assert.equal(affected[0].confidence, "name-match");
  assert.equal(affected[0].why, "name match only (guess)");
  assert.deepEqual(affected[0].via, []);
});

test("references edge produces a references reason and a conftest fixture reason", () => {
  const store = storeOf(
    [
      node("f.ts#changed", { name: "changed" }),
      node("f.ts#a", { name: "a" }),
      node("tests/conftest.py#fixture", { name: "fixture", file: "tests/conftest.py" }),
      node("tests/test_fixture.ts#case", { name: "case", kind: "test" }),
    ],
    [
      edge("f.ts#a", "f.ts#changed", "references"),
      edge("tests/conftest.py#fixture", "f.ts#changed"),
      edge("tests/test_fixture.ts#case", "tests/conftest.py#fixture"),
    ],
  );
  const { affected, graphTests } = rank(store, reachedFrom(store, ["f.ts#changed"]));
  assert.ok(affected.some((item) => item.why === "references changed"));
  assert.deepEqual(graphTests.map((item) => item.reason), ["fixture fixture (conftest)"]);
});

test("tie-breaks are deterministic: fan-in, change type, then file", () => {
  const store = storeOf(
    [
      node("f.ts#changed", { name: "changed" }),
      node("b.ts#one", { name: "one", file: "b.ts", line: 4 }),
      node("a.ts#two", { name: "two", file: "a.ts", line: 9 }),
      node("c.ts#three", { name: "three", file: "c.ts", line: 1 }),
      node("d.ts#four", { name: "four", file: "d.ts", line: 2 }),
      node("h.ts#helper", { name: "helper", file: "h.ts", kind: "test" }),
    ],
    [
      edge("b.ts#one", "f.ts#changed"),
      edge("a.ts#two", "f.ts#changed"),
      edge("c.ts#three", "f.ts#changed"),
      edge("d.ts#four", "f.ts#changed"),
      edge("h.ts#helper", "b.ts#one"),
    ],
  );
  const reached = reachedFrom(store, ["f.ts#changed"]);
  const changed = ["f.ts#changed", "a.ts#two", "d.ts#four"].map((id, i) => ({
    id,
    file: id.split("#")[0],
    line: 1,
    symbol: id.split("#")[1],
    kind: "function",
    language: "x",
    exported: true,
    changeType: i === 1 ? "deleted" : i === 2 ? "body" : "body",
    hunks: [],
  }));
  const first = rank(store, reached, changed);
  const second = rank(store, [...reached].reverse(), changed);
  assert.deepEqual(first.affected.map((a) => a.id), second.affected.map((a) => a.id));
  assert.deepEqual(
    first.affected.map((item) => item.id),
    ["b.ts#one", "a.ts#two", "d.ts#four", "c.ts#three"],
    "fan-in, then change type, then file",
  );
});

test("missing parent node and edge without a node never throw", () => {
  const store = storeOf([node("f.ts#a", { name: "a" })], []);
  const reached = [
    {
      id: "f.ts#a",
      parent: "missing.ts#gone",
      distance: 1,
      confidence: "resolved",
      edge: edge("f.ts#a", "missing.ts#gone"),
    },
    {
      id: "absent.ts#ghost",
      parent: "f.ts#a",
      distance: 2,
      confidence: "unknown",
      edge: edge("absent.ts#ghost", "f.ts#a", "calls", "unknown"),
    },
  ];
  const { affected } = rank(store, reached);
  assert.equal(affected.length, 2);
  assert.ok(affected[0].why.length > 0);
  assert.equal(affected[1].risk, "low");
  assert.equal(affected[1].symbol, "ghost");
});

function packageNode(dir) {
  return node(`pkg:${dir}`, { name: dir, file: dir, kind: "package", granularity: "package" });
}

test("package entry takes the smallest symbol distance and highest symbol risk", () => {
  const changed = {
    id: "dir/a.ts#changed",
    file: "dir/a.ts",
    line: 1,
    symbol: "changed",
    kind: "function",
    language: "x",
    exported: true,
    changeType: "body",
    hunks: [],
  };
  const store = storeOf(
    [
      node("dir/a.ts#changed", { name: "changed" }),
      node("dir/a.ts#near", { name: "near", entry: "near" }),
      node("dir/a.ts#far", { name: "far" }),
      packageNode("dir"),
      packageNode("other"),
    ],
    [],
  );
  const reached = [
    { id: "dir/a.ts#near", parent: "dir/a.ts#changed", distance: 1, confidence: "resolved", edge: edge("dir/a.ts#near", "dir/a.ts#changed") },
    { id: "dir/a.ts#far", parent: "dir/a.ts#near", distance: 2, confidence: "resolved", edge: edge("dir/a.ts#far", "dir/a.ts#near") },
    { id: "pkg:dir", parent: "pkg:other", distance: 4, confidence: "resolved", edge: edge("pkg:dir", "pkg:other", "imports") },
  ];
  const { affected } = rank(store, reached, [changed]);
  const byId = new Map(affected.map((item) => [item.id, item]));
  assert.equal(byId.get("pkg:dir").distance, 1, "nearest affected symbol, not the package hop");
  assert.equal(byId.get("pkg:dir").risk, "high", "highest affected-symbol risk");
  assert.equal(byId.get("pkg:dir").why, "package of the affected symbol near");
  assert.deepEqual(byId.get("pkg:dir").via, ["near"]);
  assert.equal(byId.has("pkg:other"), false);
});

test("the changed symbol's own package is omitted when no other symbol in it is affected", () => {
  const store = storeOf([node("only/a.ts#changed", { name: "changed" }), packageNode("only")], []);
  const changed = {
    id: "only/a.ts#changed",
    file: "only/a.ts",
    line: 1,
    symbol: "changed",
    kind: "function",
    language: "x",
    exported: true,
    changeType: "body",
    hunks: [],
  };
  const reached = [
    { id: "pkg:only", parent: "only/a.ts#changed", distance: 1, confidence: "resolved", edge: edge("pkg:only", "only/a.ts#changed") },
  ];
  const { affected } = rank(store, reached, [changed]);
  assert.deepEqual(affected, []);
});
