import { formatCurrency } from "./format.js";

/**
 * 2 hops from the change (calculateTotal <- placeOrder <- buildInvoice) and 2 hops from the
 * route, so it ranks `high`.
 */
export function buildInvoice(
  items: Array<{ cents: number; qty: number }>,
  total: number,
): string {
  return `${renderInvoiceLines(items.map((item) => formatCurrency(item.cents * item.qty)))} ${formatCurrency(total)}`;
}

/**
 * 3 hops from the route (POST -> placeOrder -> buildInvoice -> renderInvoiceLines) and no entry
 * point within 2 proven hops, so it ranks `med` (PRD §5.3 hop-distance cap).
 */
export function renderInvoiceLines(lines: string[]): string {
  return lines.join("\n");
}
