import type { Adapter } from "../../core/adapter.js";
import { claims, language } from "./files.js";

let pending: Promise<Adapter> | undefined;
const implementation = () => pending ??= import("./adapter.js").then(module => module.typescriptAdapter);

export const typescriptAdapter: Adapter & { targetedUses: (count: number) => boolean } = {
  id: language,
  claims,
  targetedUses: count => count >= 4000,
  async capabilities(ctx) { return (await implementation()).capabilities(ctx); },
  async moduleGraph(files, ctx) { return (await implementation()).moduleGraph(files, ctx); },
  async changedSymbols(diffs, ctx) { return (await implementation()).changedSymbols(diffs, ctx); },
  async resolveUses(targets, candidates, ctx) { return (await implementation()).resolveUses(targets, candidates, ctx); },
  async testSelector(ctx) { return (await implementation()).testSelector(ctx); },
};
