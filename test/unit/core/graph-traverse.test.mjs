import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphStore, weaker, isProven } from "../../../dist/core/graph.js";
import { reverseBfs } from "../../../dist/core/traverse.js";

const node = (id) => ({ id, kind: "function", name: id, language: "x", file: id.split("#")[0], line: 1, granularity: "symbol" });
const edge = (from, to, confidence = "resolved", kind = "calls") => ({ from, to, kind, confidence, file: "f", line: 1 });

function store(edges) {
  const s = new GraphStore();
  const ids = new Set(edges.flatMap((e) => [e.from, e.to]));
  s.add({ nodes: [...ids].map(node), edges, unverified: [] });
  return s;
}

test("confidence helpers", () => {
  assert.equal(weaker("resolved", "name-match"), "name-match");
  assert.equal(isProven("inferred"), true);
  assert.equal(isProven("name-match"), false);
});

test("duplicate edges keep the strongest confidence", () => {
  const s = store([edge("a", "t", "name-match"), edge("a", "t", "resolved")]);
  assert.equal(s.edgeCount, 1);
  assert.equal(s.incoming("t")[0].confidence, "resolved");
});

test("reverse BFS: distances, callees excluded, cycles safe, depth cap", () => {
  // t <- a <- b <- c <- d ; a -> x is a callee (never affected) ; a <-> b is a cycle
  const s = store([edge("a", "t"), edge("b", "a"), edge("c", "b"), edge("d", "c"), edge("a", "x"), edge("a", "b")]);
  const { reached, truncated } = reverseBfs(s, ["t"], { maxDepth: 3 });
  assert.deepEqual(
    reached.map((r) => [r.id, r.distance, r.parent]),
    [
      ["a", 1, "t"],
      ["b", 2, "a"],
      ["c", 3, "b"],
    ],
  );
  assert.equal(truncated, false);
});

test("weakest hop sets path confidence; strongest equal-length path wins", () => {
  const s = store([edge("p", "t", "name-match"), edge("q", "t"), edge("r", "p"), edge("r", "q")]);
  const r = Object.fromEntries(reverseBfs(s, ["t"]).reached.map((x) => [x.id, x]));
  assert.equal(r.p.confidence, "name-match");
  assert.equal(r.r.parent, "q");
  assert.equal(r.r.confidence, "resolved");
});

test("budget truncates and says so", () => {
  const s = store([edge("a", "t"), edge("b", "t"), edge("c", "t")]);
  const { reached, truncated } = reverseBfs(s, ["t"], { budget: 2 });
  assert.equal(reached.length, 2);
  assert.equal(truncated, true);
});

test("tests edges are not traversed by default; references are", () => {
  const s = store([edge("spec", "t", "resolved", "tests"), edge("cb", "t", "resolved", "references")]);
  assert.deepEqual(
    reverseBfs(s, ["t"]).reached.map((r) => r.id),
    ["cb"],
  );
});
