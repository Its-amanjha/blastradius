import ts from "typescript";
import type { Adapter, AdapterContext } from "../../core/adapter.js";
import { changedSymbols } from "./changes.js";
import { Analysis } from "./modules.js";
import { claims, isTestFile, language } from "./syntax.js";
import { Symbols } from "./symbols.js";

const runs = new WeakMap<AdapterContext, { analysis: Analysis; symbols: Symbols }>();
function start(ctx: AdapterContext) {
  const analysis = new Analysis(ctx);
  const run = { analysis, symbols: new Symbols(analysis) };
  runs.set(ctx, run);
  return run;
}

export const typescriptAdapter: Adapter = {
  id: language,
  claims,
  async capabilities() {
    return { fidelity: "high", toolchain: `typescript ${ts.version} (bundled)`, available: true, degradedReason: null };
  },
  async moduleGraph(files, ctx) { return start(ctx).analysis.moduleGraph(files); },
  async changedSymbols(diffs, ctx) { return changedSymbols(diffs, ctx); },
  async resolveUses(targets, candidates, ctx) {
    const run = runs.get(ctx) ?? start(ctx);
    if (!run.analysis.files.size) run.analysis.moduleGraph(candidates);
    return run.symbols.resolve(targets, candidates);
  },
  async testSelector() { return { isTestFile, async plan() { return []; } }; },
};
