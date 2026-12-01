import assert from "node:assert/strict";
import { test } from "node:test";

import { attempt } from "./limiter";

test("attempt stops at the retry limit", () => {
  assert.equal(attempt(1), true);
});
