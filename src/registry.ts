import type { Adapter } from "./core/adapter.js";
import { typescriptAdapter } from "./adapters/typescript/index.js";

function lazyAdapter(id: string, extension: string, load: () => Promise<Adapter>): Adapter {
  let pending: Promise<Adapter> | undefined;
  const adapter = () => pending ??= load();
  return {
    id,
    claims: file => file.endsWith(extension),
    async capabilities(ctx) { return (await adapter()).capabilities(ctx); },
    async moduleGraph(files, ctx) { return (await adapter()).moduleGraph(files, ctx); },
    async changedSymbols(diffs, ctx) { return (await adapter()).changedSymbols(diffs, ctx); },
    async resolveUses(targets, candidates, ctx) { return (await adapter()).resolveUses(targets, candidates, ctx); },
    async testSelector(ctx) { return (await adapter()).testSelector(ctx); },
  };
}

/** First claim wins. Language engines load only when a command needs them. */
export const adapters: readonly Adapter[] = [
  typescriptAdapter,
  lazyAdapter("python", ".py", async () => (await import("./adapters/python/index.js")).pythonAdapter),
  lazyAdapter("go", ".go", async () => (await import("./adapters/go/index.js")).goAdapter),
];
