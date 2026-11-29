import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldUseColor } from "../../../dist/render/color.js";

const cases = [
  { name: "TTY, unset NO_COLOR, unset FORCE_COLOR", isTTY: true, env: {}, expected: true },
  { name: "TTY, FORCE_COLOR=1", isTTY: true, env: { FORCE_COLOR: "1" }, expected: true },
  { name: "TTY, FORCE_COLOR=0", isTTY: true, env: { FORCE_COLOR: "0" }, expected: true },
  { name: "TTY, NO_COLOR=1", isTTY: true, env: { NO_COLOR: "1" }, expected: false },
  { name: "TTY, NO_COLOR='' (empty is still set)", isTTY: true, env: { NO_COLOR: "" }, expected: false },
  {
    name: "TTY, NO_COLOR=0 with FORCE_COLOR=1 (NO_COLOR wins)",
    isTTY: true,
    env: { NO_COLOR: "0", FORCE_COLOR: "1" },
    expected: false,
  },
  { name: "not a TTY", isTTY: false, env: {}, expected: false },
  { name: "not a TTY, FORCE_COLOR=1", isTTY: false, env: { FORCE_COLOR: "1" }, expected: false },
  {
    name: "not a TTY, NO_COLOR unset",
    isTTY: false,
    env: { NO_COLOR: undefined, FORCE_COLOR: undefined },
    expected: false,
  },
];

test("shouldUseColor table: NO_COLOR × isTTY × FORCE_COLOR", () => {
  for (const { name, isTTY, env, expected } of cases) {
    assert.equal(shouldUseColor({ isTTY, env }), expected, name);
  }
});

test("shouldUseColor does not mutate its env", () => {
  const env = { NO_COLOR: "", FORCE_COLOR: "1" };
  shouldUseColor({ isTTY: true, env });
  assert.deepEqual(env, { NO_COLOR: "", FORCE_COLOR: "1" });
});
