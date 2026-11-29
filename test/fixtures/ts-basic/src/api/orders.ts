// Consumer that reaches `calculateTotal` through the barrel `src/lib/index.ts`.
import { calculateTotal } from "../lib/index.js";

export function placeOrder(items: Array<{ cents: number; qty: number }>): number {
  return calculateTotal(items);
}
