import type { Adapter, AdapterContext, FileRef } from "../../core/adapter.js";
import path from "node:path";
import { readFileSync } from "node:fs";
import { Cache } from "../../core/cache.js";
import { FileStamps } from "../../core/file-stamps.js";
import type { ChangedSymbol, Graph } from "../../core/model.js";
import {
  changedNamespace, compilerVersion, digest, factsNamespace, inventoryKey, isGraph,
  matchesInputs, moduleNamespace, rememberFacts, requestKey, reuseFacts, semanticRefs, structuralSources, symbolNamespace, useKey,
  type CachedModules, type CachedSymbols, type Inputs,
} from "./cached-state.js";
import { claims, isTestFile, language } from "./files.js";
import type { createRuntime } from "./runtime.js";

interface Run {
  ctx: AdapterContext;
  cache: Cache;
  stamps: FileStamps;
  files: FileRef[];
  hashes: Map<string, string>;
  sourcePaths: Set<string>;
  previousHashes: Map<string, string>;
  runtime?: Promise<{ engine: ReturnType<typeof createRuntime>; graph: Graph }>;
  savedSymbols?: CachedSymbols;
}

const runs = new WeakMap<AdapterContext, Run>();
const loadRuntime = () => import("./runtime.js");

function start(ctx: AdapterContext, files: FileRef[]): Run {
  const cache = ctx.cache ?? Cache.load(ctx.cacheDir);
  const stamps = ctx.fileStamps ?? new FileStamps();
  const warnings = new Set<string>();
  const warn = (message: string): void => {
    if (warnings.has(message)) return;
    warnings.add(message);
    ctx.warn(message);
  };
  const run = { ctx: { ...ctx, cache, fileStamps: stamps, warn }, cache, stamps, files,
    hashes: new Map(files.map(file => [file.path, file.hash])),
    sourcePaths: new Set(files.map(file => path.resolve(file.abs))), previousHashes: new Map<string, string>() };
  runs.set(ctx, run);
  return run;
}

function prepare(run: Run, coldModules = false) {
  return run.runtime ??= loadRuntime().then(async ({ createRuntime }) => {
    const engine = createRuntime(run.ctx);
    if (coldModules) await engine.analysis.inputs.prefetchDirectories(run.ctx.root, run.files.map(file => file.abs));
    return { engine, graph: engine.analysis.moduleGraph(run.files) };
  });
}

async function validate(run: Run, inputs: Inputs, sources = run.sourcePaths): Promise<boolean> {
  if (!Array.isArray(inputs)) return false;
  await run.stamps.prefetch(inputs.flatMap(input => typeof input?.[0] === "string" ? [input[0]] : []));
  return matchesInputs(run.stamps, inputs, sources);
}

export const typescriptAdapter: Adapter = {
  id: language,
  claims,
  async capabilities() {
    return { fidelity: "high", toolchain: `typescript ${compilerVersion} (bundled)`, available: true, degradedReason: null };
  },
  async moduleGraph(files, ctx) {
    const candidates = files.filter(file => claims(file.path));
    const run = start(ctx, candidates);
    let missing = candidates.filter(file => !run.cache.get(factsNamespace, file.path, file.hash));
    if (missing.length && missing.length < candidates.length && missing.length <= 8) {
      missing = missing.filter(file => {
        let bytes: Buffer;
        try { bytes = run.stamps.takeContent(file.abs) ?? readFileSync(file.abs); }
        catch { return true; }
        if (bytes[0] === 0xfe || bytes[0] === 0xff) return true;
        const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
        const previous = reuseFacts(run.cache, file, text);
        if (!previous) {
          run.stamps.rememberContent(file.abs, bytes);
          return true;
        }
        run.previousHashes.set(file.path, previous);
        return false;
      });
    }
    if (missing.length && missing.length < candidates.length && missing.length <= 8) {
      const [{ extractFacts }, { CompilerInputs }] = await Promise.all([import("./modules.js"), import("./compiler-inputs.js")]);
      const inputs = new CompilerInputs(run.stamps);
      for (const file of missing) {
        const text = inputs.readSource(file.abs);
        if (text !== undefined) rememberFacts(run.cache, file, extractFacts(file.path, text));
      }
    }
    const workspace = inventoryKey(ctx.root, semanticRefs(run.cache, candidates));
    const moduleKey = inventoryKey(ctx.root, semanticRefs(run.cache, candidates, "moduleHash"));
    const saved = run.cache.get(moduleNamespace, "workspace", moduleKey) as CachedModules | undefined;
    if (saved && isGraph(saved.graph) && Array.isArray(saved.publicFiles) && Array.isArray(saved.contentInputs) &&
      candidates.every(file => run.cache.get(factsNamespace, file.path, file.hash)) &&
      await validate(run, saved.inputs, structuralSources(run.sourcePaths, saved))) {
      for (const warning of saved.warnings ?? []) run.ctx.warn(warning);
      const key = useKey(workspace, saved.graph, saved.publicFiles);
      const symbols = run.cache.get(symbolNamespace, "workspace", key) as CachedSymbols | undefined;
      if (symbols?.results && await validate(run, symbols.inputs)) run.savedSymbols = symbols;
      if (!ctx.cache) run.cache.save();
      return saved.graph;
    }
    const { graph } = await prepare(run, true);
    if (!ctx.cache) run.cache.save();
    return graph;
  },
  async changedSymbols(diffs, ctx) {
    const run = runs.get(ctx);
    const cacheable = run && diffs.every(diff => diff.status === "deleted" || run.hashes.has(diff.file));
    const key = cacheable ? digest([ctx.root, diffs, diffs.map(diff => run.hashes.get(diff.file))]) : undefined;
    const saved = key && run?.cache.get(changedNamespace, "worktree", key);
    if (Array.isArray(saved)) return saved as ChangedSymbol[];
    if (key && run && run.previousHashes.size) {
      const priorKey = digest([ctx.root, diffs, diffs.map(diff => run.previousHashes.get(diff.file) ?? run.hashes.get(diff.file))]);
      const prior = run.cache.get(changedNamespace, "worktree", priorKey);
      if (Array.isArray(prior)) {
        run.cache.set(changedNamespace, "worktree", key, prior);
        if (!ctx.cache) run.cache.save();
        return prior as ChangedSymbol[];
      }
    }
    const { changedSymbols } = await loadRuntime();
    const changed = changedSymbols(diffs, ctx);
    if (key && run) {
      run.cache.set(changedNamespace, "worktree", key, changed);
      if (!ctx.cache) run.cache.save();
    }
    return changed;
  },
  async resolveUses(targets, candidates, ctx) {
    const run = runs.get(ctx) ?? start(ctx, candidates);
    const hit = run.savedSymbols?.results[requestKey(targets, semanticRefs(run.cache, candidates))];
    if (isGraph(hit)) return hit;
    const { engine } = await prepare(run);
    const graph = await engine.symbols.resolve(targets, candidates);
    if (!ctx.cache) run.cache.save();
    return graph;
  },
  async testSelector() { return { isTestFile, async plan() { return []; } }; },
};
