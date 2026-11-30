import { Parser } from "./parser.js";

export class MonthParser extends Parser {
  private value = 0;

  parse(text: string): number {
    const month = Number(text.slice(5, 7));
    this.value = month;
    return month;
  }

  set(value: number): void {
    this.value = value;
  }
}
