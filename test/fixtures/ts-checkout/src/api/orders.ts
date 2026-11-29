import { calculateTotal } from "../lib/cart.js";
import { buildInvoice } from "../lib/invoice.js";

/** Calls `calculateTotal` (the changed symbol) and `buildInvoice`. 1 hop from the change. */
export function placeOrder(items: Array<{ cents: number; qty: number }>): number {
  const total = calculateTotal(items);
  buildInvoice(items, total);
  return total;
}
