import { MonthParser } from "./month-parser.js";
import { Parser } from "./parser.js";
import { YearParser } from "./year-parser.js";

export const parsers: Parser[] = [new YearParser(), new MonthParser()];
