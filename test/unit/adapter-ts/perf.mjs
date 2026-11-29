import path from "node:path";
import { performance } from "node:perf_hooks";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { discover } from "../../../dist/core/discover.js";

const root = path.resolve(process.argv[2]);
const ctx = { root, cacheDir: process.argv[3] ?? path.join(root, ".blastradius"), runnerGateOpen: false, warn: console.error };
const files = discover(root, [adapter]).byAdapter.get(adapter.id);
const start = performance.now();
const modules = await adapter.moduleGraph(files, ctx);
const graphMs = performance.now() - start;
const target = "pkgs/core/src/toDate/index.ts#toDate";
const names = new Set(modules.edges.filter(edge => edge.to === "pkgs/core/src/toDate/index.ts").map(edge => edge.from));
const candidates = files.filter(file => names.has(file.path)).slice(0, 100);
if (candidates.length !== 100) throw new Error(`Expected 100 direct consumers, found ${candidates.length}`);
const hop = performance.now();
const first = await adapter.resolveUses([target], candidates, ctx);
const firstMs = performance.now() - hop;
const frontier = [...new Set(first.edges.filter(edge => edge.from.includes("#")).map(edge => edge.from))];
if (!frontier.length) throw new Error("No consumers found");
const next = performance.now();
const second = await adapter.resolveUses(frontier, candidates, ctx);
console.log(JSON.stringify({ files: files.length, graphMs: Math.round(graphMs), candidates: candidates.length,
  firstMs: Math.round(firstMs), secondMs: Math.round(performance.now() - next), firstEdges: first.edges.length,
  secondEdges: second.edges.length, peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
