import assert from "node:assert/strict";
import { test } from "node:test";
import { br, fixture, names, toolchainSkip } from "./helpers.mjs";

for (const name of names) {
  test(`map --json lists every ${name} node and edge`, { skip: await toolchainSkip(name) }, (t) => {
    const { root, key } = fixture(t, name);
    const result = br(root, "map", "--json");
    assert.equal(result.status, 0, result.stderr || result.error);
    const graph = JSON.parse(result.stdout);
    assert.ok(Array.isArray(graph.nodes) && Array.isArray(graph.edges));
    const nodeIds = new Set(graph.nodes.map((node) => node.id));
    const edgeKeys = new Set(graph.edges.map((edge) => `${edge.from}|${edge.kind}|${edge.to}`));
    for (const node of key.nodes) {
      assert.ok(nodeIds.has(node.id), `missing node ${node.id}`);
    }
    for (const edge of key.edges) {
      const keyValue = `${edge.from}|${edge.kind}|${edge.to}`;
      assert.ok(edgeKeys.has(keyValue), `missing edge ${keyValue}`);
    }
    t.diagnostic(`${name}: ${graph.nodes.length} nodes, ${graph.edges.length} links`);
  });
}

test("map text output prints the graph", (t) => {
  const { root } = fixture(t, "ts-basic");
  const result = br(root, "map");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\d+ nodes, \d+ links\n/);
  assert.match(result.stdout, /calls .*calculateTotal/);
});
