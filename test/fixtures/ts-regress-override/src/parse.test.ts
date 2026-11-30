import { parse } from "./parse.js";

export function testParse(): void {
  if (parse("2026-11-30") !== 2037) throw new Error("unexpected total");
}
