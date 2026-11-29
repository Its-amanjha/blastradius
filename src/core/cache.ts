import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * `.blastradius/cache.json`: per-file analysis results keyed by
 * namespace (adapter id + adapter version + config hash) -> path -> content hash.
 * A corrupt or foreign cache file is treated as empty; the cache never fails a run.
 */

const FORMAT = 1;

interface Entry {
  hash: string;
  data: unknown;
}

interface CacheFile {
  format: number;
  namespaces: Record<string, Record<string, Entry>>;
}

export class Cache {
  private dirty = false;

  private constructor(
    private readonly file: string,
    private readonly content: CacheFile,
  ) {}

  static load(cacheDir: string): Cache {
    const file = path.join(cacheDir, "cache.json");
    let content: CacheFile = { format: FORMAT, namespaces: {} };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CacheFile>;
      if (parsed.format === FORMAT && parsed.namespaces && typeof parsed.namespaces === "object") {
        content = { format: FORMAT, namespaces: parsed.namespaces };
      }
    } catch {
      // missing or corrupt: start empty
    }
    return new Cache(file, content);
  }

  /** Cached data for this file, only if its content hash still matches. */
  get(namespace: string, relPath: string, hash: string): unknown {
    const entry = this.content.namespaces[namespace]?.[relPath];
    return entry && entry.hash === hash ? entry.data : undefined;
  }

  set(namespace: string, relPath: string, hash: string, data: unknown): void {
    (this.content.namespaces[namespace] ??= {})[relPath] = { hash, data };
    this.dirty = true;
  }

  /** Drop entries for files that no longer exist. */
  prune(namespace: string, livePaths: Iterable<string>): void {
    const ns = this.content.namespaces[namespace];
    if (!ns) return;
    const live = new Set(livePaths);
    for (const p of Object.keys(ns)) {
      if (!live.has(p)) {
        delete ns[p];
        this.dirty = true;
      }
    }
  }

  /** Atomic write (temp file + rename). Failures are swallowed: caching is best effort. */
  save(): boolean {
    if (!this.dirty) return true;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.content));
      renameSync(tmp, this.file);
      this.dirty = false;
      return true;
    } catch {
      return false;
    }
  }
}
