import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Adapter, FileRef } from "./adapter.js";
import type { Cache } from "./cache.js";
import type { FileStamps } from "./file-stamps.js";
import { listFiles, repoRoot, type GitRunner } from "./git.js";
import { compareStrings, toPosix } from "./paths.js";

/** Directories skipped by the filesystem walk (used only when git is unavailable). */
const WALK_SKIP = new Set([
  ".git", "node_modules", "dist", "build", "out", "coverage", ".blastradius",
  "__pycache__", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache", "vendor", "target",
]);

export interface Discovery {
  root: string;
  usedGit: boolean;
  totalFiles: number;
  /** Adapter id -> claimed files, sorted by path. Every registered adapter has an entry. */
  byAdapter: Map<string, FileRef[]>;
  unclaimed: number;
}

/** All project files, posix, relative to root. Prefers git (respects .gitignore). */
interface ProjectFiles {
  paths: string[];
  usedGit: boolean;
}

const hashNamespace = "file-hashes@1";

export function listProjectFiles(root: string, knownGit?: boolean, untracked?: string[], git?: GitRunner): ProjectFiles {
  if (knownGit ?? repoRoot(root, git) !== null) {
    const files = listFiles(root, untracked, git);
    if (files !== null) return { paths: files, usedGit: true };
  }
  return { paths: walk(root), usedGit: false };
}

function walk(root: string): string[] {
  const out: string[] = [];
  const stack = [""];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!WALK_SKIP.has(e.name)) stack.push(childRel);
      } else if (e.isFile()) {
        out.push(toPosix(childRel));
      }
    }
  }
  return out.sort(compareStrings);
}

export function hashFile(abs: string): string | null {
  try {
    return createHash("sha1").update(readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

export async function prefetchHashes(root: string, files: readonly string[], cache: Cache, stamps: FileStamps): Promise<void> {
  const missing = files.flatMap(file => {
    const abs = path.join(root, file);
    const stamp = stamps.stamp(abs);
    return stamp && typeof cache.get(hashNamespace, file, stamp) !== "string" ? [{ file, abs, stamp }] : [];
  });
  for (let i = 0; i < missing.length; i += 64) {
    await Promise.all(missing.slice(i, i + 64).map(async ({ file, abs, stamp }) => {
      const bytes = await readFile(abs).catch(() => undefined);
      if (!bytes) return;
      cache.set(hashNamespace, file, stamp, createHash("sha1").update(bytes).digest("hex"));
      stamps.rememberContent(abs, bytes);
    }));
  }
}

/** Route every file to the first adapter (registry order) that claims it. */
export function discover(root: string, adapters: readonly Adapter[], options: {
  cache?: Cache; stamps?: FileStamps; inventory?: ProjectFiles;
} = {}): Discovery {
  const absRoot = path.resolve(root);
  const { paths, usedGit } = options.inventory ?? listProjectFiles(absRoot);
  const { cache, stamps } = options;
  const live: string[] = [];
  const byAdapter = new Map<string, FileRef[]>(adapters.map((a) => [a.id, []]));
  let unclaimed = 0;
  let total = 0;

  for (const rel of paths) {
    const abs = path.join(absRoot, rel);
    const owner = adapters.find((a) => a.claims(rel));
    if (!owner) {
      live.push(rel);
      unclaimed++;
      total++;
      continue;
    }
    const stamp = stamps?.stamp(abs);
    if (stamp === null) continue;
    const entry = stamp ? cache?.get(hashNamespace, rel, stamp) : undefined;
    const hash = typeof entry === "string" ? entry : hashFile(abs);
    if (hash && stamp && entry !== hash) cache?.set(hashNamespace, rel, stamp, hash);
    if (hash) live.push(rel);
    if (hash === null) continue; // listed by git but deleted from disk
    total++;
    byAdapter.get(owner.id)!.push({ path: rel, abs, hash });
  }
  cache?.prune(hashNamespace, live);
  return { root: absRoot, usedGit, totalFiles: total, byAdapter, unclaimed };
}
