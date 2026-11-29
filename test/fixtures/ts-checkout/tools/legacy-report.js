// Plain JS outside the tsconfig program. It calls `calculateTotal` with no import at all, so the
// call site can only be matched by NAME to src/lib/cart.ts#calculateTotal -> risk `low`.
export function legacyReport(items) {
  return calculateTotal(items) * 0.9;
}
