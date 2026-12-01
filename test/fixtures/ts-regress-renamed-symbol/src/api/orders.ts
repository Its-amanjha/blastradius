import { calculateTotal } from "../lib/pricing";

export function placeOrder(items: number[]): number {
  return calculateTotal(items);
}
