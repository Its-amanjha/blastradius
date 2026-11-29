import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import type { FileRef } from "../../core/adapter.js";
import type { FileStamps } from "../../core/file-stamps.js";
import type { Graph } from "../../core/model.js";

export const compilerVersion = (createRequire(import.meta.url)("typescript/package.json") as { version: string }).version;
export const factsNamespace = "typescript@2";
export const moduleNamespace = `typescript-modules@3:${compilerVersion}`;
export const symbolNamespace = `typescript-symbols@3:${compilerVersion}`;
export const changedNamespace = `typescript-changed@1:${compilerVersion}`;

export type Inputs = Array<[path: string, stamp: string | null, missingNames?: string[]]>;

export interface CachedModules {
  inputs: Inputs;
  graph: Graph;
  publicFiles: string[];
  nested: boolean;
  configWarning?: string;
}

export interface CachedSymbols {
  inputs: Inputs;
  results: Record<string, Graph>;
}

export const nestedWarning = "Nested TypeScript configs are ignored; analysis uses the root config.";

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function inventoryKey(root: string, files: FileRef[]): string {
  return digest([root, files.map(file => [file.path, file.hash]).sort()]);
}

export function useKey(workspace: string, graph: Graph, publicFiles: string[]): string {
  return digest([workspace, graph.nodes, graph.edges, publicFiles]);
}

export function requestKey(targets: string[], candidates: FileRef[]): string {
  return digest([[...targets].sort(), candidates.map(file => [file.path, file.hash]).sort()]);
}

export function inputStamp(stamps: FileStamps, file: string, strict: boolean): string | null {
  const stat = stamps.get(file);
  return !strict && stat?.isDirectory() ? `dir:${stat.dev}:${stat.ino}:${stat.mode}` : stamps.stamp(file);
}

export function matchesInputs(stamps: FileStamps, inputs: Inputs): boolean {
  if (!Array.isArray(inputs)) return false;
  return inputs.every(input => {
    if (!Array.isArray(input) || typeof input[0] !== "string") return false;
    const [file, stamp, missing] = input;
    if (!missing) return inputStamp(stamps, file, !stamp?.startsWith("dir:")) === stamp;
    return Array.isArray(missing) && (stamps.stamp(file) === stamp || missing.every(name =>
      typeof name === "string" && stamps.stamp(path.join(file, name)) === null));
  });
}

export function isGraph(graph?: Graph): graph is Graph {
  return Array.isArray(graph?.edges) && Array.isArray(graph.nodes) && Array.isArray(graph.unverified);
}
