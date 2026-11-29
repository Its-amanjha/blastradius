import { placeOrder } from "@/orders.js";

export function POST() {
  return placeOrder(10);
}
