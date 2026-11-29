import type { AdapterContext } from "../../core/adapter.js";
import { Analysis } from "./modules.js";
import { Symbols } from "./symbols.js";

export { changedSymbols } from "./changes.js";

export function createRuntime(ctx: AdapterContext) {
  const analysis = new Analysis(ctx);
  return { analysis, symbols: new Symbols(analysis) };
}
