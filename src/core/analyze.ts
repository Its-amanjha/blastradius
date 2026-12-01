import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterContext, FileDiff, FileRef, TestSelector } from "./adapter.js";
import type { CoverageHit } from "../coverage/map.js";
import { AnalysisBudget, type AnalysisLimits } from "./budget.js";
import { Cache } from "./cache.js";
import { FileStamps } from "./file-stamps.js";
import { createGitRunner, headSha, isDirty, listFiles, listIndexIdentities, repository, showFiles, workingChanges } from "./git.js";
import type { ChangedSymbol, Graph, GraphEdge, GraphNode, Report, TestCandidate, TestEntry, Unverified } from "./model.js";
import { compareStrings, toPosix } from "./paths.js";

export type AnalyzeMode = { kind: "changed"; ref: string } | { kind: "uses"; target: string } | { kind: "map" };
export interface AnalyzeOptions {
  root: string;
  mode: AnalyzeMode;
  languages?: string[];
  runnerGateOpen: boolean;
  maxDepth?: number;
  limits?: AnalysisLimits;
  progress?: (line: string) => void;
  graphOnly?: boolean;
}

const budget = 5000;
const version = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as
  { version: string }).version;
const kinds = ["imports", "calls", "references", "extends", "implements", "renders", "tests"] as const;

interface RunnerSelection {
  root: string;
  candidates: TestCandidate[];
  coverage?: CoverageHit[];
  changedFiles: string[];
  languages: string[];
  ctx: AdapterContext;
}

interface Runners {
  selectTests(input: RunnerSelection): Promise<Pick<Report["stats"], "testsTotal" | "testsTotalSource"> &
    { tests: TestEntry[]; warnings: string[] }>;
  runTests(tests: TestEntry[], options: { root: string; dryRun: boolean; runnerArgs?: string[] }): Promise<number>;
}

export async function loadRunners(): Promise<Runners | undefined> {
  // Optional until the runner module lands.
  const module = new URL("../runners/index.js", import.meta.url);
  if (!existsSync(fileURLToPath(module))) return undefined;
  return await import(module.href) as Runners;
}

interface ActiveAdapter {
  adapter: Adapter;
  files: FileRef[];
  selector?: TestSelector;
}

export async function analyze(opts: AnalyzeOptions, adapters?: readonly Adapter[]): Promise<Report> {
  return (await analyzeGraph(opts, adapters)).report;
}

export async function analyzeGraph(opts: AnalyzeOptions, adapters?: readonly Adapter[]):
  Promise<{ report: Report; graph: Graph }> {
  const start = performance.now();
  const limit = new AnalysisBudget(start, opts.progress);
  try { return await analyzeWithinBudget(opts, adapters, start, limit); }
  finally { limit.close(); }
}

async function analyzeWithinBudget(opts: AnalyzeOptions, adapters: readonly Adapter[] | undefined,
  start: number, limit: AnalysisBudget): Promise<{ report: Report; graph: Graph }> {
  // Real path: macOS temp folders are symlinks (/var -> /private/var) and Windows has 8.3 short
  // names (RUNNER~1). Git and the TypeScript compiler report real paths, so the root must match.
  const requested = realRoot(path.resolve(opts.root));
  const ref = opts.mode.kind === "changed" ? opts.mode.ref : undefined;
  if (ref?.startsWith("-")) throw new Error("The comparison ref must be a Git revision.");
  const git = createGitRunner();
  const lookup = repository(requested, git.asynchronous);
  const localCache = Cache.load(path.join(requested, ".blastradius"));
  const head = localCache.get("git-location@1", "head", requested);
  const warmPaths = localCache.get("analysis-paths@1", "prefetch", requested);
  const localStamps = new FileStamps();
  const previousClean = ref === "HEAD" ? localCache.get("git-clean@1", "worktree", requested) : undefined;
  const preferStatus = Array.isArray(previousClean) && previousClean.length <= 32 && previousClean.every(item =>
    Array.isArray(item) && typeof item[0] === "string" && validFile(item[0]) &&
    localStamps.stamp(path.join(requested, item[0])) === item[1]);
  // A previous root lookup lets us start read-only Git work immediately. The
  // fresh lookup still verifies the root and the status query verifies HEAD.
  const narrowDiff = localCache.get("git-size@1", "worktree", requested) === "large" ||
    ref === "HEAD" && (localStamps.get(path.join(requested, ".git", "index"))?.size ?? 0) >= 1_000_000;
  const localChanges = !opts.graphOnly && (head === null || typeof head === "string" && /^[a-f0-9]{40,64}$/.test(head))
    ? workingChanges(requested, head, ref, git, preferStatus, narrowDiff).then(result => ({ result }), error => ({ error }))
    : undefined;
  const preflight = localChanges && Array.isArray(warmPaths) && warmPaths.length <= budget * 2
    ? localStamps.prefetch(warmPaths.filter((file): file is string => typeof file === "string" && validFile(file))
      .map(file => path.join(requested, file)), false)
    : undefined;
  const analysisModules = Promise.all([
    import("./discover.js"), import("./graph.js"), import("./risk.js"), import("./traverse.js"),
    adapters ?? import("../registry.js").then(module => module.adapters),
  ]);
  const repo = await lookup;
  if (!repo && opts.mode.kind === "changed") throw new Error("No Git repository found in the current directory.");
  const root = repo?.root ?? requested;
  const changes = repo && !opts.graphOnly ? root === requested && localChanges ? localChanges.then(value => {
    if ("error" in value) throw value.error;
    return value.result;
  }) : workingChanges(root, repo.sha, ref, git, false,
    ref === "HEAD" && (localStamps.get(repo.index)?.size ?? 0) >= 1_000_000) : undefined;
  // Awaited later, after other work: mark it handled now so an early failure (a bad --since ref)
  // reaches the command as a normal error instead of an unhandled rejection (exit 1).
  changes?.catch(() => {});
  const warnings = new Set<string>();
  const warn = (text: string): void => { warnings.add(clean(text, root)); };
  const issues = new Map<string, Set<string>>();
  const cacheDir = path.join(root, ".blastradius");
  const cache = root === requested ? localCache : Cache.load(cacheDir);
  const fileStamps = root === requested ? localStamps : new FileStamps();
  const ctx: AdapterContext & { diffs?: readonly FileDiff[]; largeCallerSearch?: boolean } = { root, cacheDir, cache, fileStamps,
    runnerGateOpen: opts.runnerGateOpen, warn, analysisBudget: limit };
  const issue = (adapter: Adapter, text: string): void => {
    const messages = issues.get(adapter.id) ?? new Set<string>();
    messages.add(text);
    issues.set(adapter.id, messages);
  };
  async function safely<T>(adapter: Adapter, work: () => Promise<T>): Promise<T | undefined> {
    try { return await work(); }
    catch (error) {
      issue(adapter, error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  const canClaim = (adapter: Adapter, file: string): boolean => {
    try { return adapter.claims(file); }
    catch (error) {
      issue(adapter, error instanceof Error ? error.message : String(error));
      return false;
    }
  };
  const [{ discover, listProjectFiles, prefetchHashes }, { GraphStore }, { rankAffected }, { reverseBfs }, available] =
    await analysisModules;
  const chosen = available.filter(adapter => !opts.languages || opts.languages.includes(adapter.id));
  for (const language of opts.languages ?? []) {
    if (!chosen.some(adapter => adapter.id === language)) warn(`${language}: adapter is unavailable`);
  }
  const active: ActiveAdapter[] = [];
  const graph: Graph = { nodes: [], edges: [], unverified: [] };
  const nodes = new Map<string, GraphNode>();
  const store = new GraphStore();
  const merge = (part: Graph): void => {
    for (const node of part.nodes) {
      if (!validFile(node.file)) continue;
      const prior = nodes.get(node.id);
      if (!prior || node.entry || node.isTest && !prior.isTest) nodes.set(node.id, node);
      store.addNode(node);
    }
    for (const edge of part.edges) {
      if (!validFile(edge.file)) continue;
      store.addEdge(edge);
    }
    for (const site of part.unverified) {
      if (validFile(site.file)) store.addUnverified(site);
    }
  };
  const { state, diffs: rawDiffs } = await changes ?? { diffs: [] };
  if (state && root === requested && state.sha !== head) {
    cache.set("git-location@1", "head", requested, state.sha);
  }
  const dirty = !opts.graphOnly && !!repo && (state?.dirty ?? isDirty(root, git));
  const diffs = rawDiffs.filter(diff => !diff.file.startsWith(".blastradius/"));
  ctx.diffs = diffs;
  if (preflight && root === requested) {
    await preflight;
    // Recheck files Git observed changing while the metadata reads were in flight.
    for (const diff of diffs) {
      fileStamps.invalidate(path.join(root, diff.file));
      if (diff.oldFile) fileStamps.invalidate(path.join(root, diff.oldFile));
    }
  }
  const enabled = opts.mode.kind === "changed"
    ? chosen.filter(adapter => diffs.some(diff => canClaim(adapter, diff.file)))
    : chosen;
  const runnerModule = opts.mode.kind === "uses" || diffs.length || opts.runnerGateOpen
    ? loadRunners().then(result => ({ result }), error => ({ error }))
    : undefined;
  const revision = opts.mode.kind === "changed" && opts.mode.ref === "HEAD" ? state?.sha : undefined;
  if (opts.mode.kind === "changed") {
    const needsText = diffs.filter(diff => ["modified", "deleted", "renamed"].includes(diff.status) &&
      enabled.some(adapter => canClaim(adapter, diff.file)));
    const missing = new Set<string>();
    for (const diff of needsText) {
      const file = diff.oldFile ?? diff.file;
      const saved = revision && cache.get("git-old-text@1", file, revision);
      if (typeof saved === "string") diff.oldText = saved;
      else missing.add(file);
    }
    const blobs = showFiles(root, revision ?? opts.mode.ref, [...missing], git);
    for (const diff of needsText) {
      if (diff.oldText !== undefined) continue;
      const file = diff.oldFile ?? diff.file;
      diff.oldText = blobs.get(file);
      if (revision && diff.oldText !== undefined) cache.set("git-old-text@1", file, revision, diff.oldText);
    }
    cache.prune("git-old-text@1", needsText.map(diff => diff.oldFile ?? diff.file));
  }

  const indexStamp = repo && state && fileStamps.stamp(repo.index);
  const inventoryKey = repo && state && indexStamp ? JSON.stringify([root, repo.index, state.sha, indexStamp]) : undefined;
  const savedFiles = inventoryKey && cache.get("git-index@1", "tracked", inventoryKey);
  const tracked = Array.isArray(savedFiles) ? savedFiles as string[] : state ? listFiles(root, [], git) : null;
  if (tracked && inventoryKey && tracked !== savedFiles) cache.set("git-index@1", "tracked", inventoryKey, tracked);
  const projectFiles = tracked && state ? {
    paths: [...new Set([...tracked, ...state.untracked])].sort(compareStrings), usedGit: true,
  } : listProjectFiles(root, !!repo, state?.untracked, git);
  if (ref === "HEAD" && state && !state.dirty && projectFiles.paths.length <= 32) {
    const snapshot = projectFiles.paths.filter(validFile).map(file => [file, fileStamps.stamp(path.join(root, file))]);
    if (JSON.stringify(snapshot) !== JSON.stringify(previousClean)) cache.set("git-clean@1", "worktree", root, snapshot);
  }
  const owners = new Map(projectFiles.paths.map(file =>
    [file, chosen.find(adapter => canClaim(adapter, file))]));
  const enabledSet = new Set(enabled);
  let claimed = projectFiles.paths.filter(file => {
    const owner = owners.get(file);
    return owner && enabledSet.has(owner);
  });
  limit.configure(opts.mode.kind, projectFiles.paths.length, opts.limits ?? {});
  const large = projectFiles.paths.length >= 10_000;
  if (large && !narrowDiff) cache.set("git-size@1", "worktree", root, "large");
  // No default ceiling: a complete answer beats a fast partial one. BLASTRADIUS_MAX_FILES opts in.
  const maxFiles = opts.limits?.files;
  if (maxFiles !== undefined && claimed.length > maxFiles) {
    const touched = new Set(diffs.map(diff => diff.file));
    if (opts.limits?.files === undefined) claimed = prioritizedFiles(claimed, touched);
    else claimed = [...claimed.filter(file => touched.has(file)), ...claimed.filter(file => !touched.has(file))];
    limit.omit(claimed.slice(Math.max(maxFiles, touched.size)), "file limit");
    claimed = claimed.slice(0, Math.max(maxFiles, touched.size));
  }
  type TargetedAdapter = Adapter & { targetedUses?: (count: number) => boolean };
  const prefersTargetedUses = (adapter: Adapter, count: number) => opts.mode.kind === "changed" &&
    (adapter as TargetedAdapter).targetedUses?.(count) === true;
  const initialTargets = new Set(enabled.filter(adapter => prefersTargetedUses(adapter,
    claimed.filter(file => owners.get(file) === adapter).length)));
  const cleanRefs = new Map<string, FileRef>();
  if (initialTargets.size && ref === "HEAD" && state?.trackedChanges && inventoryKey) {
    const previous = cache.get("git-index-identities@1", "tracked", inventoryKey) as Array<[string, string]> | undefined;
    const entries = previous ?? listIndexIdentities(root, git);
    if (!previous && entries.length) cache.set("git-index-identities@1", "tracked", inventoryKey, entries);
    const dirtyPaths = new Set([...state.trackedChanges, ...state.untracked, ...diffs.flatMap(diff =>
      [diff.file, ...(diff.oldFile ? [diff.oldFile] : [])])]);
    const allowed = new Set(claimed);
    for (const [file, oid] of entries) {
      const owner = owners.get(file);
      if (owner && initialTargets.has(owner) && allowed.has(file) && !dirtyPaths.has(file)) {
        cleanRefs.set(file, { path: file, abs: path.join(root, file), hash: "git:" + oid });
      }
    }
    claimed = claimed.filter(file => !cleanRefs.has(file));
  }
  limit.checkpoint(10);
  if (large) {
    // Reserve time for module and symbol analysis on the files already read.
    const sliceMs = opts.mode.kind === "map" ? 20_000 : 6000;
    const cutoff = maxFiles === undefined ? Infinity : performance.now() + Math.floor(limit.remaining(sliceMs * 2) / 2);
    let offset = 0;
    while (offset < claimed.length && limit.checkpoint() && performance.now() < cutoff) {
      const batch = claimed.slice(offset, offset + 128);
      await fileStamps.prefetch(batch.map(file => path.join(root, file)));
      await prefetchHashes(root, batch, cache, fileStamps);
      offset += batch.length;
    }
    if (offset < claimed.length) {
      limit.omit(claimed.slice(offset), "discovery time limit");
      claimed = claimed.slice(0, offset);
    }
  } else {
    await fileStamps.prefetch(claimed.map(file => path.join(root, file)));
    await prefetchHashes(root, claimed, cache, fileStamps);
  }
  ctx.allSymbols = opts.mode.kind === "map" && (large || claimed.length > 256);
  const allowed = !large && maxFiles === undefined ? undefined : new Set(claimed);
  const discovery = discover(root, enabled.map(adapter => ({
    ...adapter, claims: file => owners.get(file) === adapter && (!allowed || allowed.has(file)),
  })), { cache, stamps: fileStamps, inventory: projectFiles });
  for (const ref of cleanRefs.values()) discovery.byAdapter.get(owners.get(ref.path)!.id)?.push(ref);
  if (enabled.some(adapter => discovery.byAdapter.get(adapter.id)?.length)) {
    try { mkdirSync(cacheDir, { recursive: true }); } catch { /* caching is best effort */ }
  }
  ctx.largeCallerSearch = enabled.some(adapter =>
    prefersTargetedUses(adapter, discovery.byAdapter.get(adapter.id)?.length ?? 0));
  limit.checkpoint(25);
  const changed: ChangedSymbol[] = [];
  for (const adapter of enabled) {
    const files = discovery.byAdapter.get(adapter.id) ?? [];
    const owned = diffs.filter(diff => canClaim(adapter, diff.file));
    if (!files.length && !owned.length) continue;
    const capabilities = await safely(adapter, () => adapter.capabilities(ctx));
    if (capabilities?.degradedReason || capabilities?.available === false) {
      issue(adapter, capabilities.degradedReason ?? "adapter unavailable");
    }
    const modules = limit.checkpoint() ? await safely(adapter, () => adapter.moduleGraph(files, ctx)) : undefined;
    if (!modules && !limit.checkpoint()) limit.omit(files.map(file => file.path));
    if (modules) {
      merge(modules);
      const selector = await safely(adapter, () => adapter.testSelector(ctx));
      active.push({ adapter, files, selector });
    }
    for (const file of files) {
      if (nodes.has(file.path)) continue;
      const node: GraphNode = { id: file.path, file: file.path, name: path.posix.basename(file.path),
        kind: "file", granularity: "file", language: adapter.id, line: 1 };
      nodes.set(node.id, node);
      store.addNode(node);
    }
    if (owned.length) {
      const symbols = await safely(adapter, () => adapter.changedSymbols(owned, ctx));
      const attributed = new Set(symbols?.map(symbol => symbol.file));
      changed.push(...(symbols ?? []), ...owned.filter(diff => !attributed.has(diff.file)).map(diff =>
        fileChange(adapter.id, diff.file, diff.hunks[0]?.newStart || diff.hunks[0]?.oldStart || 1)));
    }
  }

  if (opts.mode.kind === "uses") {
    const needle = opts.mode.target;
    const at = /^(.+):(\d+)$/.exec(needle);
    if (at) {
      const file = toPosix(path.relative(root, path.resolve(requested, at[1]!)));
      const line = Number(at[2]);
      const owner = active.find(item => item.files.some(candidate => candidate.path === file));
      if (!owner || !Number.isSafeInteger(line) || line < 1) throw new Error(`Unknown target '${needle}'.`);
      const found = await safely(owner.adapter, () => owner.adapter.changedSymbols([
        syntheticDiff(file, line, 1),
      ], ctx));
      changed.push(...(found?.length ? found : [fileChange(owner.adapter.id, file, line)]));
    } else {
      const file = toPosix(path.relative(root, path.resolve(requested, needle)));
      const exact = active.find(item => item.files.some(candidate => candidate.path === file));
      if (exact) changed.push(fileChange(exact.adapter.id, file, 1));
      else {
        const inventory = await declarations(active, ctx, cache, safely);
        const matches = inventory.filter(node => node.id === needle || node.symbol === needle ||
          node.id.slice(node.file.length + 1) === needle);
        if (matches.length !== 1) throw new Error(matches.length ?
          `Ambiguous symbol '${needle}': ${matches.map(node => node.id).sort(compareStrings).slice(0, 5).join(", ")}` :
          `Unknown symbol '${needle}'.`);
        changed.push(...matches);
      }
    }
  }

  const full = opts.mode.kind === "map";
  const depth = opts.maxDepth ?? 3;
  const changedFiles = [...new Set(opts.mode.kind === "changed" ? diffs.map(diff => diff.file) :
    changed.map(node => node.file))].filter(validFile).sort(compareStrings);
  const changedNodes = changed.filter(node => validFile(node.file));
  const inventory = full && !ctx.allSymbols ? await declarations(active, ctx, cache, safely) : [];
  const seeds = full ? inventory : changed;
  for (const symbol of seeds) {
    if (nodes.has(symbol.id) || !validFile(symbol.file)) continue;
    merge({ nodes: [{ id: symbol.id, file: symbol.file, line: symbol.line,
      kind: symbol.kind, name: symbol.symbol, language: symbol.language,
      granularity: symbol.id === symbol.file ? "file" : "symbol", exported: symbol.exported }],
      edges: [], unverified: [] });
  }
  // Reconstruct the comparison view from Git blobs and unchanged worktree files.
  // Keep caches separate: the same absolute path can now name two different sources.
  const historical = new Map<Adapter, { ctx: AdapterContext; files: FileRef[] }>();
  for (const { adapter, files } of active) {
    if (!changed.some(symbol => symbol.language === adapter.id && symbol.changeType === "deleted")) continue;
    const owned = diffs.filter(diff => canClaim(adapter, diff.file));
    const historicalSources = Object.fromEntries(owned.flatMap(diff => diff.oldText === undefined
      ? [] : [[diff.oldFile ?? diff.file, diff.oldText]]));
    const historicalExcluded = new Set(owned.filter(diff => diff.status === "renamed" ||
      diff.status === "added" || diff.status === "untracked").map(diff => diff.file));
    const refs = new Map(files.filter(file => !historicalExcluded.has(file.path)).map(file => [file.path, file]));
    for (const [file, source] of Object.entries(historicalSources)) {
      refs.set(file, { path: file, abs: path.join(root, file),
        hash: createHash("sha1").update(source).digest("hex") });
    }
    const oldCtx: AdapterContext = { ...ctx, cache: Cache.load(path.join(cacheDir, "historical-view")),
      historicalSources, historicalExcluded };
    const oldFiles = [...refs.values()];
    const modules = await safely(adapter, () => adapter.moduleGraph(oldFiles, oldCtx));
    if (modules) {
      merge(modules);
      historical.set(adapter, { ctx: oldCtx, files: oldFiles });
    }
  }
  limit.checkpoint(45);
  const targeted = new Set(active.filter(item => prefersTargetedUses(item.adapter, item.files.length) &&
    changed.every(symbol => symbol.language !== item.adapter.id || symbol.id.includes("#")))
    .map(item => item.adapter));
  const candidatePaths = new Set(changedFiles);
  for (const diff of diffs) if (diff.oldFile) candidatePaths.add(diff.oldFile);
  if (full) {
    for (const item of active) for (const file of item.files) candidatePaths.add(file.path);
  } else if (active.some(item => !targeted.has(item.adapter))) {
    const packages = [...nodes.values()].filter(node => node.granularity === "package");
    const packageDir = (node: GraphNode): string => node.id.startsWith("pkg:") ?
      node.id.slice(4) || "." : path.posix.dirname(node.file);
    const directories = new Set([...candidatePaths].map(file => path.posix.dirname(file)));
    const moduleSeeds = [...candidatePaths, ...packages.filter(pkg => directories.has(packageDir(pkg))).map(pkg => pkg.id)];
    const importers = reverseBfs(store, moduleSeeds, { maxDepth: depth + 1, budget, kinds: ["imports"] });
    if (importers.truncated) warn(`Analysis truncated at ${budget} import dependents.`);
    const reachable = new Set([...moduleSeeds, ...importers.reached.map(item => item.id)]);
    for (const id of reachable) {
      const node = nodes.get(id);
      if (node?.granularity !== "package") candidatePaths.add(node?.file ?? id);
    }
    const packageDirs = new Set(packages.filter(pkg => reachable.has(pkg.id)).map(packageDir));
    if (packageDirs.size) {
      for (const { files } of active) for (const file of files) {
        if (packageDirs.has(path.posix.dirname(file.path))) candidatePaths.add(file.path);
      }
    }
  }
  const candidates = active.map(item => ({ ...item, files: targeted.has(item.adapter) ? item.files : item.files.filter(file => candidatePaths.has(file.path)) }));
  for (const [adapter, old] of historical) {
    if (!targeted.has(adapter)) old.files = old.files.filter(file => candidatePaths.has(file.path));
  }
  const queryKinds = targeted.size && active.every(item => targeted.has(item.adapter))
    ? kinds.filter(kind => kind !== "imports") : kinds;
  const starts = [...new Set(seeds.map(node => node.id))];
  let frontier = starts;
  let traversal: ReturnType<typeof reverseBfs> = { reached: [], truncated: false };
  const queried = new Set<string>();
  for (let hop = 1; hop <= (full ? 1 : depth) && (frontier.length || ctx.allSymbols); hop++) {
    for (const item of candidates) {
      const ids = frontier.filter(id => nodes.get(id)?.language === item.adapter.id &&
        (!targeted.has(item.adapter) || id.includes("#")));
      if (!ids.length && !ctx.allSymbols) continue;
      if (!limit.checkpoint()) { limit.omit(item.files.map(file => file.path)); continue; }
      if (item.files.length) {
        const uses = await safely(item.adapter, () => item.adapter.resolveUses(ids, item.files, ctx));
        if (uses) {
          merge(uses);
          if (targeted.has(item.adapter)) for (const site of uses.unverified) candidatePaths.add(site.file);
        }
      }
      const old = historical.get(item.adapter);
      if (old) {
        const uses = await safely(item.adapter, () => item.adapter.resolveUses(ids, old.files, old.ctx));
        if (uses) merge(uses);
      }
    }
    if (full) break;
    for (const id of frontier) queried.add(id);
    traversal = reverseBfs(store, starts, { maxDepth: hop, budget, kinds: queryKinds });
    if (traversal.truncated) {
      warn(`Analysis truncated at ${budget} dependents.`);
      break;
    }
    frontier = traversal.reached.filter(item => !queried.has(item.id) &&
      (!targeted.size || item.confidence === "resolved" || item.confidence === "inferred" ||
        !candidates.some(candidate => targeted.has(candidate.adapter) &&
          candidate.adapter.id === nodes.get(item.id)?.language))).map(item => item.id);
  }

  const paths = [...fileStamps.requested].map(file => toPosix(path.relative(root, file))).filter(validFile).sort(compareStrings);
  if (paths.length <= budget * 2 && JSON.stringify(paths) !== JSON.stringify(warmPaths)) {
    cache.set("analysis-paths@1", "prefetch", root, paths);
  }
  limit.checkpoint(90);
  cache.save();
  const partialWarning = limit.warning();
  if (partialWarning) warnings.add(partialWarning);
  for (const [language, messages] of issues) warn(`${language}: ${[...messages].join("; ")}`);
  graph.nodes = [...nodes.values()].sort((a, b) => compareStrings(a.id, b.id));
  graph.edges = graph.nodes.flatMap(node => store.incoming(node.id)).filter(edge => nodes.has(edge.from));
  graph.unverified = store.unverified().filter(site => candidatePaths.has(site.file));

  const isTestNode = (node: GraphNode): boolean =>
    !!node.isTest || node.kind === "test" || !!active.find(item => item.adapter.id === node.language)
      ?.selector?.isTestFile(node.file);
  const rankedStore = new GraphStore();
  if (traversal.reached.length) rankedStore.add(graph);
  const ranked = traversal.reached.length ? rankAffected({ store: rankedStore, changed, reached: traversal.reached, isTestNode }) :
    { affected: [], graphTests: [] };
  const represented = new Set(owners.values());
  const languages = chosen.filter(adapter => enabledSet.has(adapter)
    ? discovery.byAdapter.get(adapter.id)?.length : represented.has(adapter)).map(adapter => adapter.id).sort(compareStrings);

  const loaded = await runnerModule;
  if (loaded && "error" in loaded) throw loaded.error;
  const runners = loaded?.result;
  const coverage = opts.mode.kind === "changed" && diffs.length && process.env.BLASTRADIUS_DISABLE_COVERAGE !== "1" &&
    existsSync(path.join(cacheDir, "coverage-map.json"))
    ? (await import("../coverage/map.js")).selectCoverage(root, diffs, new Set(chosen.map(adapter => adapter.id)), warn)
    : undefined;
  const selected = runners && (!limit.exhausted || ranked.graphTests.length || coverage?.length || opts.runnerGateOpen)
    ? await runners.selectTests({
    root, candidates: ranked.graphTests, coverage, changedFiles, languages: languages.filter(language =>
      active.some(item => item.adapter.id === language)), ctx,
  }) : { tests: [], testsTotal: active.reduce((total, item) =>
    total + item.files.filter(file => item.selector?.isTestFile(file.path)).length, 0),
    testsTotalSource: "glob" as const, warnings: [] };
  for (const warning of selected.warnings) warn(warning);
  if (!runners && (ranked.graphTests.length || opts.runnerGateOpen)) warn("Test selection and execution are unavailable.");

  const report: Report = {
    tool: "blastradius", version, source: { root: toPosix(root), sha: state ? state.sha : opts.graphOnly ? repo?.sha ?? null : repo ? headSha(root, git) : null,
      dirty, ref: opts.mode.kind === "changed" ? opts.mode.ref : "HEAD", languages },
    changedFiles, changed: changedNodes,
    affected: ranked.affected.filter(node => nodes.has(node.id) && validFile(node.file)),
    tests: selected.tests.filter(test => validFile(test.file)), unverified: [],
    warnings: [...warnings].sort(compareStrings),
    stats: { files: discovery.totalFiles, symbols: graph.nodes.filter(node => node.granularity === "symbol").length,
      links: graph.edges.length, ms: Math.round(performance.now() - start),
      testsTotal: selected.testsTotal, testsTotalSource: selected.testsTotalSource },
  };
  // `unverified` is narrowed last: it depends on what the run actually reached.
  report.unverified = (full ? [] : filterUnverified(report, graph)).map(({ file, line, reason, language }) =>
    ({ file, line, reason: clean(reason, root), language }));
  return { report, graph };
}

/**
 * "Can't prove" answers one question: where could this change reach that the analysis could
 * not follow? A site is kept when it sits inside a declaration the change touched (changed or
 * affected) — for a dynamic site, that is the function the call is written in — or when an
 * adapter names the declarations the site could reach and the run reached one of them (a
 * dynamic dispatch whose implementation changed). Everything else is unrelated noise.
 */
export function filterUnverified(report: Report, graph: Graph): Unverified[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const scope = new Set([...report.changed.map(item => item.id), ...report.affected.map(item => item.id)]);
  const ranges = new Map<string, Array<[number, number]>>();
  const whole = new Set<string>();
  const cover = (file: string, line: number, endLine?: number): void => {
    const list = ranges.get(file) ?? [];
    list.push([line, Math.max(line, endLine ?? line)]);
    ranges.set(file, list);
  };
  for (const item of [...report.changed, ...report.affected]) {
    const node = nodes.get(item.id);
    if (item.id === item.file || node && node.granularity !== "symbol") {
      // A whole-file or package-level item covers every site in its file.
      whole.add(item.file);
      continue;
    }
    if (node) cover(node.file, node.line, node.endLine);
    else cover(item.file, item.line, item.line);
  }
  const reached = (site: Unverified): readonly string[] =>
    (site as Unverified & { reaches?: readonly string[] }).reaches ?? [];
  return graph.unverified.filter(site => {
    if (reached(site).some(id => scope.has(id))) return true;
    if (whole.has(site.file)) return true;
    if (!ranges.has(site.file)) return false;
    // A site with no line speaks for the whole file; one with a line must sit in a
    // declaration the change touched.
    if (site.line === undefined) return true;
    return (ranges.get(site.file) ?? []).some(([start, end]) => site.line! >= start && site.line! <= end);
  });
}

function fileChange(language: string, file: string, line: number): ChangedSymbol {
  return { id: file, file, line, symbol: path.posix.basename(file), kind: "file", language,
    exported: false, changeType: "body", hunks: [] };
}

function syntheticDiff(file: string, line: number, count: number): FileDiff {
  return { file, status: "modified", hunks: [{ oldStart: line, oldLines: count, newStart: line, newLines: count }] };
}

async function declarations(
  active: ActiveAdapter[], ctx: AdapterContext, cache: Cache,
  safely: <T>(adapter: Adapter, work: () => Promise<T>) => Promise<T | undefined>,
): Promise<ChangedSymbol[]> {
  const inventory: ChangedSymbol[] = [];
  for (const { adapter, files } of active) {
    const namespace = adapter.id + "@pipeline-declarations-1";
    for (const file of files) {
      if (ctx.analysisBudget && !ctx.analysisBudget.checkpoint()) { ctx.analysisBudget.omit([file.path]); continue; }
      const cached = cache.get(namespace, file.path, file.hash) as ChangedSymbol[] | undefined;
      if (cached) {
        inventory.push(...cached);
        continue;
      }
      const found = await safely(adapter, async () => {
        const text = readFileSync(file.abs, "utf8");
        return adapter.changedSymbols([syntheticDiff(file.path, 1, text.split("\n").length)], ctx);
      });
      if (found) {
        cache.set(namespace, file.path, file.hash, found);
        inventory.push(...found);
      }
    }
    cache.prune(namespace, files.map(file => file.path));
  }
  return inventory;
}

function prioritizedFiles(files: string[], touched: ReadonlySet<string>): string[] {
  const folders = new Set([...touched].map(file => path.posix.dirname(file)));
  const areas = new Set([...touched].map(file => file.split("/", 1)[0]));
  const groups: string[][] = [[], [], [], [], [], []];
  for (const file of files) {
    const parts = file.split("/");
    const secondary = parts.some(part => /^(?:deps|vendor|third_party|fixtures?|testdata|generated|dist)$/i.test(part));
    const test = parts.some(part => /^(?:test|tests|__tests__|spec|examples?|benchmark)$/i.test(part));
    const index = touched.has(file) ? 0 : folders.has(path.posix.dirname(file)) ? 1 :
      secondary ? 5 : areas.has(parts[0]!) ? 2 : test ? 4 : 3;
    groups[index]!.push(file);
  }
  return groups.flat();
}

function validFile(file: string): boolean {
  return !!file && !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file) &&
    !file.includes("\\") && !file.split("/").includes("..");
}

function clean(text: string, root: string): string {
  return text.replaceAll(root, ".").replaceAll(toPosix(root), ".")
    .replace(/(^|[\s("'=])[A-Za-z]:[\\/][^"'<>|;\r\n]*?\.exe\b/gi, "$1<path>")
    .replace(/(^|[\s("'=])(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)[^\s"'<>|]+/g, "$1<path>")
    .replace(/\s+/g, " ").trim();
}

function realRoot(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}
