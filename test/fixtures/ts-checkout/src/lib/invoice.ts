import { formatCurrency } from "./format.js";

/**
 * 2 hops from the change (calculateTotal <- placeOrder <- buildInvoice) but a CALLEE, so it is
 * never a dependent of the change and is not in the scenario's `affected` (C6.7).
 */
export function buildInvoice(
  items: Array<{ cents: number; qty: number }>,
  total: number,
): string {
  return `${renderInvoiceLines(items.map((item) => formatCurrency(item.cents * item.qty)))} ${formatCurrency(total)}`;
}

/**
 * 3 hops from the route (POST -> placeOrder -> buildInvoice -> renderInvoiceLines) and a callee of
 * buildInvoice, so `med` would apply to its own dependents, never to itself (C6.7).
 */
export function renderInvoiceLines(lines: string[]): string {
  return lines.join("\n");
}
