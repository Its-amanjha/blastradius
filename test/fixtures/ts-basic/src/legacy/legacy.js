// Plain JavaScript (allowJs + checkJs) importing and calling a TypeScript function.
import { calculateTotal } from "../lib/index.js";

/**
 * @param {Array<{ cents: number, qty: number }>} items
 * @returns {number}
 */
export function legacyTotal(items) {
  return calculateTotal(items) + 1;
}
