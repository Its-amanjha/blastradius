import { calculateTotal } from "../lib/cart.js";

/**
 * Handler of the plain-JS Express-style registration in `src/server/app.js`
 * (`app.post("/api/legacy", legacyCheckout)`), so it is an entry point at 1 proven hop.
 */
export function legacyCheckout(body: { items: Array<{ cents: number; qty: number }> }): {
  total: number;
} {
  return { total: calculateTotal(body.items) };
}
