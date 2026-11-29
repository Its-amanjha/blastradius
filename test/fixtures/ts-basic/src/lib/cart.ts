/**
 * Cart totals. `calculateTotal` is the changed symbol of the ts-basic scenario.
 * Declared here, re-exported by the barrel `src/lib/index.ts`, so every consumer edge
 * must point at THIS file, never at the barrel.
 */
export function calculateTotal(items: Array<{ cents: number; qty: number }>): number {
  let total = 0;
  for (const item of items) {
    total += item.cents * item.qty;
  }
  return total;
}
