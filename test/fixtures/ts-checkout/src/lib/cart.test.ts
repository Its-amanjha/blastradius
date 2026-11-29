import { describe, expect, it } from "vitest";
import { calculateTotal } from "@/lib/cart.js";

describe("calculateTotal", () => {
  it("sums line items", () => {
    expect(calculateTotal([{ cents: 250, qty: 2 }])).toBe(500);
  });
});
