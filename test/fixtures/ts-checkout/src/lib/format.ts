/** Formats cents as dollars. Called from `buildInvoice` in `src/lib/invoice.ts` (a callee, never affected). */
export function formatCurrency(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
