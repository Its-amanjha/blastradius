import { addFee } from "@example/core";
import { format } from "@/local.js";

export function placeOrder(amount: number) {
  return format(addFee(amount));
}
