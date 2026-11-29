/** Formats cents as dollars. Called from `renderInvoice` in `src/lib/invoice.ts`. */
export function formatCurrency(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
