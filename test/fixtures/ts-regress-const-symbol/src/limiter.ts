import { retryLimit } from "./constants";

export function attempt(count: number): boolean {
  return count < retryLimit;
}
