// Consumer that reaches `formatTotal` through the `@/` path alias from tsconfig.json.
import { formatTotal } from "@/lib/format";

export function renderReceipt(items: Array<{ cents: number; qty: number }>): string {
  return `receipt: ${formatTotal(items)}`;
}
