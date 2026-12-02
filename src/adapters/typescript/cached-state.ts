import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import type { FileDiff, FileRef } from "../../core/adapter.js";
import type { FileStamps } from "../../core/file-stamps.js";
import type { Cache } from "../../core/cache.js";
import type { ChangedSymbol, Graph } from "../../core/model.js";

export const compilerVersion = (createRequire(import.meta.url)("typescript/package.json") as { version: string }).version;
export const factsNamespace = "typescript@11";
export const moduleNamespace = `typescript-modules@8:${compilerVersion}`;
export const symbolNamespace = `typescript-symbols@18:${compilerVersion}`;
export const changedNamespace = `typescript-changed@3:${compilerVersion}`;
const shapeNamespace = `typescript-source-shape@1:${compilerVersion}`;

export interface SourceShape {
  checksum: string;
  operands: Array<[number, number]>;
}

export function sourceShape(text: string, operands: SourceShape["operands"]): string | undefined {
  let offset = 0;
  const chunks: string[] = [];
  for (const [start, end] of operands) {
    if (start < offset || end > text.length || !/^(?:0|[1-9][0-9]*)$/.test(text.slice(start, end))) return;
    chunks.push(text.slice(offset, start), "0");
    offset = end;
  }
  return digest(chunks.join("") + text.slice(offset));
}

export function rememberFacts(cache: Cache, file: FileRef, facts: { shape?: SourceShape }): void {
  cache.set(factsNamespace, file.path, file.hash, facts);
  if (facts.shape) cache.set(shapeNamespace, file.path, "latest", { hash: file.hash, shape: facts.shape });
}

export function reuseFacts(cache: Cache, file: FileRef, text: string): string | undefined {
  const last = cache.get(shapeNamespace, file.path, "latest") as { hash: string; shape: SourceShape } | undefined;
  if (!last?.shape || !Array.isArray(last.shape.operands) ||
    sourceShape(text, last.shape.operands) !== last.shape.checksum) return;
  const facts = cache.get(factsNamespace, file.path, last.hash) as { shape?: SourceShape } | undefined;
  if (!facts) return;
  rememberFacts(cache, file, facts);
  return last.hash;
}

export type Inputs = Array<[path: string, stamp: string | null, missingNames?: string[]]>;

export interface CachedModules {
  inputs: Inputs;
  graph: Graph;
  publicFiles: string[];
  warnings: string[];
  contentInputs: string[];
}

export interface CachedSymbols {
  inputs: Inputs;
  results: Record<string, Graph>;
}


export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function inventoryKey(root: string, files: FileRef[]): string {
  return digest([root, files.map(file => [file.path, file.hash]).sort()]);
}

export function semanticRefs(cache: Cache, files: FileRef[], field: "semanticHash" | "moduleHash" = "semanticHash"): FileRef[] {
  return files.map(file => {
    const facts = cache.get(factsNamespace, file.path, file.hash) as Record<typeof field, string> | undefined;
    return facts?.[field] ? { ...file, hash: facts[field] } : file;
  });
}

export function structuralSources(sources: ReadonlySet<string>, saved: CachedModules): Set<string> {
  const strict = new Set(saved.contentInputs.map(file => path.resolve(file)));
  return new Set([...sources].filter(file => !strict.has(file)));
}

export function useKey(workspace: string, graph: Graph, publicFiles: string[]): string {
  return digest([workspace, graph.nodes, graph.edges, publicFiles]);
}

export function requestKey(targets: string[], candidates: FileRef[], dispatchChange?: ChangedSymbol, previous?: FileDiff): string {
  const inputs = [[...targets].sort(), candidates.map(file => [file.path, file.hash]).sort()];
  return digest(dispatchChange ? [...inputs, "dispatch-case", dispatchChange.id, dispatchChange.hunks, previous?.hunks, previous?.oldText] : inputs);
}

export function inputStamp(stamps: FileStamps, file: string, strict: boolean): string | null {
  const stat = stamps.get(file);
  return !strict && stat?.isDirectory() ? `dir:${stat.dev}:${stat.ino}:${stat.mode}` : stamps.stamp(file);
}

export function matchesInputs(stamps: FileStamps, inputs: Inputs, equivalentSources?: ReadonlySet<string>): boolean {
  if (!Array.isArray(inputs)) return false;
  return inputs.every(input => {
    if (!Array.isArray(input) || typeof input[0] !== "string") return false;
    const [file, stamp, missing] = input;
    if (!missing) {
      const current = inputStamp(stamps, file, !stamp?.startsWith("dir:"));
      if (current === stamp) return true;
      // A semantic inventory already covers these source bytes. Preserve the
      // filesystem identity check because resolution can depend on symlinks.
      return !!(equivalentSources?.has(path.resolve(file)) && current && stamp &&
        !current.startsWith("dir:") && !stamp.startsWith("dir:") &&
        current.split(":").slice(0, 3).join(":") === stamp.split(":").slice(0, 3).join(":"));
    }
    return Array.isArray(missing) && (stamps.stamp(file) === stamp || missing.every(name =>
      typeof name === "string" && stamps.stamp(path.join(file, name)) === null));
  });
}

export function isGraph(graph?: Graph): graph is Graph {
  return Array.isArray(graph?.edges) && Array.isArray(graph.nodes) && Array.isArray(graph.unverified);
}
