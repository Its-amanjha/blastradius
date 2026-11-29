import { calculateTotal } from "./cart.js";
import { padCents } from "../odd dir/spacing.js";

/** Formats the cart total. Second caller of `calculateTotal`, plus the spaced-directory consumer. */
export function formatTotal(items: Array<{ cents: number; qty: number }>): string {
  return padCents(calculateTotal(items));
}
