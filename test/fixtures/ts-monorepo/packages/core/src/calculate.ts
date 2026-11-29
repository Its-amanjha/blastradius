import { fee } from "@/local.js";

export function addFee(amount: number) {
  return amount + fee();
}
