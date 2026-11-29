import { roundCents } from "../odd dir/rounding.js";

/**
 * Cart totals. The changed symbol of the ts-checkout scenario:
 *   calculateTotal <- placeOrder <- POST /api/checkout
 * It also calls into the directory whose name contains a space.
 */
export function calculateTotal(items: Array<{ cents: number; qty: number }>): number {
  let total = 0;
  for (const item of items) {
    total += item.cents * item.qty;
  }
  return roundCents(total);
}
