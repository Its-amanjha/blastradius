import assert from "node:assert/strict";
import { test } from "node:test";
import { affectedKeys, br, fixture, names, validate, toolchainSkip } from "./helpers.mjs";

for (const name of names) {
  test(`uses resolves ${name} from file#symbol and file:line`, { skip: await toolchainSkip(name) }, (t) => {
    const { root, scenario, line } = fixture(t, name);
    const expected = scenario.affected.map((item) => [item.id, item.distance, item.risk]).sort();
    const targets = [
      `${scenario.change.file}#${scenario.change.symbol}`,
      `${scenario.change.file}:${line}`,
    ];
    for (const target of targets) {
      const result = br(root, "uses", target, "--json");
      assert.equal(result.status, 0, `${target}: ${result.stderr || result.error}`);
      const report = JSON.parse(result.stdout);
      assert.ok(validate(report), `${target}: ${JSON.stringify(validate.errors)}`);
      assert.ok(report.changed.some((node) => node.symbol === scenario.change.symbol), target);
      assert.deepEqual(affectedKeys(report), expected, target);
      t.diagnostic(`${target}: ${JSON.stringify(affectedKeys(report))}`);
    }
  });
}

test("uses an unknown symbol exits 3 with a clear message", (t) => {
  const { root } = fixture(t, "ts-checkout");
  const result = br(root, "uses", "not-a-real-symbol", "--json");
  assert.equal(result.status, 3);
  assert.match(result.stderr, /Unknown symbol 'not-a-real-symbol'/);
  assert.equal(result.stdout, "");
});
