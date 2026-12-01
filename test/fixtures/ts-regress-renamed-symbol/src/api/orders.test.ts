import assert from "node:assert/strict";
import { test } from "node:test";

import { placeOrder } from "./orders";

test("placeOrder returns the total", () => {
  assert.equal(placeOrder([1, 2]), 3);
});
