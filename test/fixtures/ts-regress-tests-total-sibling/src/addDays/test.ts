import assert from "node:assert/strict";
import { test } from "node:test";

import { addDays } from "./index";

test("adds the given number of days", () => {
  assert.equal(addDays(new Date(2020, 0, 1), 2).getDate(), 3);
});
