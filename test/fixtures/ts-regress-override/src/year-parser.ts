import { Parser } from "./parser.js";

export class YearParser extends Parser {
  private value = 0;

  parse(text: string): number {
    const year = Number(text.slice(0, 4));
    this.value = year;
    return year;
  }

  set(value: number): void {
    this.value = value;
  }
}
