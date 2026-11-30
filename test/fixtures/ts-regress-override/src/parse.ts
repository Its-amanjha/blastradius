import { parsers } from "./parsers.js";

export function parse(text: string): number {
  let total = 0;
  for (const parser of parsers) {
    total += parser.parse(text);
  }
  return total;
}
