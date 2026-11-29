import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run } from "../core/proc.js";
import { resolveGo, goEnv } from "../adapters/go/toolchain.js";
import { resolvePython, type PythonToolchain } from "../adapters/python/toolchain.js";
import { groupKey, resolveRunnerBin } from "./plan.js";
import type { Check, PendingTest } from "./types.js";

export interface ValidateOptions {
  root: string;
  gateOpen: boolean;
  cacheDir: string;
  warn(message: string): void;
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "");
  return line ? line.trim() : "";
}

export function parsePlaywrightList(output: string): number | null {
  const total = /^\s*Total:\s*(\d+)\s+tests?/im.exec(output);
  if (total?.[1]) return Number(total[1]);
  const lines = output.split(/\r?\n/).filter((l) => l.includes("\u203a"));
  return lines.length > 0 ? lines.length : null;
}

export function parsePytestCollected(output: string): number | null {
  if (/no tests? collected/i.test(output)) return 0;
  const collected = /(\d+)\s+tests?\s+collected/i.exec(output);
  if (collected?.[1]) return Number(collected[1]);
  const nodeIds = output.split(/\r?\n/).filter((l) => /::\S/.test(l) && !/^\s*=+/.test(l));
  return nodeIds.length > 0 ? nodeIds.length : null;
}

export function parseGoTestList(output: string): number {
  return output.split(/\r?\n/).filter((l) => /^Test\w*$/.test(l.trim())).length;
}

interface ListCache {
  version: 1;
  entries: Record<string, number>;
}

function readListCache(cacheDir: string): ListCache {
  try {
    const parsed = JSON.parse(readFileSync(path.join(cacheDir, "runner-list-cache.json"), "utf8")) as ListCache;
    if (parsed && parsed.version === 1 && parsed.entries) return parsed;
  } catch {
    // no cache yet
  }
  return { version: 1, entries: {} };
}

function writeListCache(cacheDir: string, cache: ListCache): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(path.join(cacheDir, "runner-list-cache.json"), JSON.stringify(cache));
  } catch {
    // a cache miss is not an error
  }
}

/** Cache key for a list run: the exact file content set, so edits invalidate it. */
function contentHash(files: Array<{ abs: string; rel: string }>): string {
  const h = createHash("sha1");
  for (const file of [...files].sort((a, b) => a.rel.localeCompare(b.rel))) {
    let body = "";
    try {
      body = createHash("sha1").update(readFileSync(file.abs)).digest("hex");
    } catch {
      body = "missing";
    }
    h.update(`${file.rel}\u0000${body}\n`);
  }
  return h.digest("hex");
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

async function validatePlaywrightGroup(group: PendingTest[], opts: ValidateOptions): Promise<Map<string, Check>> {
  const out = new Map<string, Check>();
  const first = group[0];
  if (!first) return out;
  const cwd = first.placement.cwd;
  const files = group.map((p) => ({ abs: p.abs, rel: p.placement.arg }));
  const hash = contentHash(files);
  const cache = readListCache(opts.cacheDir);
  const cached = cache.entries[hash];

  const bin = resolveRunnerBin(cwd, "playwright", opts.root);
  if (!bin) {
    const reason = "playwright is not installed under node_modules";
    for (const p of group) out.set(p.key, { validated: "none", reason });
    return out;
  }
  if (cached !== undefined) {
    for (const p of group) out.set(p.key, { validated: "list", total: cached, totalSource: "list" });
    return out;
  }

  const rels = group.map((p) => p.placement.arg);
  const r = run(process.execPath, [bin, "test", "--list", ...rels], { cwd, timeoutMs: 180_000 });
  if (!r.ok) {
    const detail = firstLine(r.stderr) || firstLine(r.stdout) || (r.error ?? `exit ${r.status ?? "?"}`);
    const reason = `playwright test --list failed: ${detail}`;
    for (const p of group) out.set(p.key, { validated: "none", reason });
    return out;
  }
  const total = parsePlaywrightList(r.stdout) ?? group.length;
  cache.entries[hash] = total;
  writeListCache(opts.cacheDir, cache);
  for (const p of group) out.set(p.key, { validated: "list", total, totalSource: "list" });
  return out;
}

function validateCypress(p: PendingTest): Check {
  const config = ["cypress.config.ts", "cypress.config.js", "cypress.config.mjs", "cypress.config.cjs"];
  const hasConfig = config.some((name) => existsSync(path.join(p.placement.cwd, name)));
  if (!hasConfig) return { validated: "none", reason: "no cypress.config.* next to the spec" };
  if (!existsSync(p.abs)) return { validated: "none", reason: `spec not found: ${p.placement.arg}` };
  return { validated: "paths" };
}

async function collectPytest(
  group: PendingTest[],
  opts: ValidateOptions,
  python: () => Promise<{ toolchain: PythonToolchain | null; notes: string[] }>,
): Promise<Map<string, Check>> {
  const out = new Map<string, Check>();
  const { toolchain, notes } = await python();
  if (!toolchain) {
    const reason = `python interpreter unavailable${notes.length ? ` (${notes.join("; ")})` : ""}`;
    for (const p of group) out.set(p.key, { validated: "none", reason });
    return out;
  }
  const rels = group.map((p) => p.placement.arg);
  const r = run(
    toolchain.exe,
    [...toolchain.prefix, "-m", "pytest", "--collect-only", "-q", "-p", "no:cacheprovider", ...rels],
    { cwd: opts.root, timeoutMs: 180_000 },
  );
  if (!r.ok) {
    const detail = firstLine(r.stderr) || firstLine(r.stdout) || (r.error ?? `exit ${r.status ?? "?"}`);
    const reason = `pytest --collect-only failed: ${detail}`;
    for (const p of group) out.set(p.key, { validated: "none", reason });
    return out;
  }
  const total = parsePytestCollected(r.stdout) ?? parsePytestCollected(r.stderr);
  if (total === null) {
    const reason = "pytest --collect-only produced no parseable node ids";
    for (const p of group) out.set(p.key, { validated: "none", reason });
    return out;
  }
  for (const p of group) out.set(p.key, { validated: "collected", total, totalSource: "collected" });
  return out;
}

function listGoPackage(p: PendingTest, goExe: string, opts: ValidateOptions): Check {
  const r = run(goExe, ["test", "-list", ".", p.placement.arg], {
    cwd: p.placement.cwd,
    env: goEnv(),
    timeoutMs: 180_000,
  });
  if (!r.ok) {
    const detail = firstLine(r.stderr) || firstLine(r.stdout) || (r.error ?? `exit ${r.status ?? "?"}`);
    return { validated: "none", reason: `go test -list ${p.placement.arg} failed: ${detail}` };
  }
  return { validated: "collected", total: parseGoTestList(r.stdout), totalSource: "collected" };
}

/**
 * Validates merged tests. With the runner gate closed nothing is spawned at all: every entry is
 * `none` with no reason (no check was attempted). With the gate open each runner gets the check
 * its ecosystem allows, and only an attempted-but-failed check adds `validatedReason`.
 */
export async function validateTests(pending: PendingTest[], opts: ValidateOptions): Promise<Map<string, Check>> {
  const out = new Map<string, Check>();
  if (!opts.gateOpen) {
    for (const p of pending) out.set(p.key, { validated: "none" });
    return out;
  }

  let python: Promise<{ toolchain: PythonToolchain | null; notes: string[] }> | null = null;
  const pythonToolchain = (): Promise<{ toolchain: PythonToolchain | null; notes: string[] }> => {
    python ??= Promise.resolve(resolvePython());
    return python;
  };

  const groups = groupBy(pending, (p) => groupKey(p.placement));
  for (const group of groups.values()) {
    const runner = group[0]?.placement.runner;
    if (!runner) continue;
    if (runner === "playwright") {
      for (const [k, v] of await validatePlaywrightGroup(group, opts)) out.set(k, v);
      continue;
    }
    if (runner === "pytest") {
      for (const [k, v] of await collectPytest(group, opts, pythonToolchain)) out.set(k, v);
      continue;
    }
    if (runner === "cypress") {
      for (const p of group) out.set(p.key, validateCypress(p));
      continue;
    }
    if (runner === "go-test") {
      const { toolchain, notes } = resolveGo();
      if (!toolchain) {
        const reason = `go unavailable${notes.length ? ` (${notes.join("; ")})` : ""}`;
        for (const p of group) out.set(p.key, { validated: "none", reason });
        continue;
      }
      for (const p of group) out.set(p.key, listGoPackage(p, toolchain.exe, opts));
      continue;
    }
    // vitest, jest, node:test, unittest: no cheap list mode that avoids running the tests, so
    // the honest label is "none" with no check attempted (and therefore no reason).
    for (const p of group) out.set(p.key, { validated: "none" });
  }
  return out;
}

/** Removes a temporary file without failing the run. */
export function removeQuietly(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // best effort
  }
}
