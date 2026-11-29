import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Adapter, FileRef } from "./adapter.js";
import { listFiles, repoRoot } from "./git.js";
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
export function listProjectFiles(root: string): { paths: string[]; usedGit: boolean } {
  if (repoRoot(root) !== null) {
    const files = listFiles(root);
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

/** Route every file to the first adapter (registry order) that claims it. */
export function discover(root: string, adapters: readonly Adapter[]): Discovery {
  const absRoot = path.resolve(root);
  const { paths, usedGit } = listProjectFiles(absRoot);
  const byAdapter = new Map<string, FileRef[]>(adapters.map((a) => [a.id, []]));
  let unclaimed = 0;
  let total = 0;

  for (const rel of paths) {
    const abs = path.join(absRoot, rel);
    const owner = adapters.find((a) => a.claims(rel));
    if (!owner) {
      unclaimed++;
      total++;
      continue;
    }
    const hash = hashFile(abs);
    if (hash === null) continue; // listed by git but deleted from disk
    total++;
    byAdapter.get(owner.id)!.push({ path: rel, abs, hash });
  }
  return { root: absRoot, usedGit, totalFiles: total, byAdapter, unclaimed };
}
