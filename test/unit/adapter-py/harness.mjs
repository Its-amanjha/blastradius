/**
 * Shared helpers for the Python adapter tests. Not a test file itself (no `.test.mjs`
 * suffix), so the npm test glob does not pick it up.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function fixturePath(name) {
  return fileURLToPath(new URL(`../../../test/fixtures/${name}`, import.meta.url));
}

export function distModule(rel) {
  return import(new URL(`../../../dist/${rel}`, import.meta.url).href);
}

/** Pass `{ skip: reason }` to node:test when there is no usable interpreter. */
export async function pythonSkip() {
  const { resolvePython } = await import(new URL("../../../dist/adapters/python/toolchain.js", import.meta.url).href);
  const { toolchain, notes } = resolvePython();
  return toolchain ? false : `no usable python (${notes.join("; ")})`;
}

export function listFiles(root, filter = () => true) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childRel);
      else if (filter(childRel)) out.push(childRel);
    }
  };
  walk("");
  return out.sort();
}

export function fileRefs(root, paths) {
  return paths.map((p) => {
    const abs = path.join(root, p);
    return { path: p, abs, hash: createHash("sha1").update(readFileSync(abs)).digest("hex") };
  });
}

export function pythonFiles(root) {
  return fileRefs(root, listFiles(root, (p) => p.endsWith(".py")));
}

export function makeContext(root, cacheDir, warns = []) {
  return { root, cacheDir, runnerGateOpen: false, warn: (message) => warns.push(message) };
}

export function tempDir(prefix = "br-py-") {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

export function writeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
}

export function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function symbolNodes(graph) {
  return graph.nodes
    .filter((node) => node.kind !== "file")
    .map((node) => ({ id: node.id, kind: node.kind, exported: node.exported, line: node.line }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function edgeRows(graph) {
  return graph.edges
    .map((edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, confidence: edge.confidence, line: edge.line }))
    .sort((a, b) =>
      a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.line - b.line,
    );
}

export function entryRows(graph) {
  return graph.nodes
    .filter((node) => node.entry)
    .map((node) => ({ id: node.id, kind: node.entry.kind, label: node.entry.label, file: node.entry.file, line: node.entry.line }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
