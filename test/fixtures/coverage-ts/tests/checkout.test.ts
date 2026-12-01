import { expect, test } from "vitest";
import * as methods from "../subject.js";

test("dispatches by a string key", () => {
  const key = ["ch", "arge"].join("") as keyof typeof methods;
  expect(methods[key]()).toBe(9);
});
