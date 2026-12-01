import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * `.blastradius/cache.json`: per-file analysis results keyed by
 * namespace (adapter id + adapter version + config hash) -> path -> content hash.
 * A corrupt or foreign cache file is treated as empty; the cache never fails a run.
 */

const FORMAT = 1;

/** Warnings owed to the command layer, drained once per run. */
const warnings = new Set<string>();

export function drainCacheWarnings(): string[] {
  const pending = [...warnings];
  warnings.clear();
  return pending;
}

interface Entry {
  hash: string;
  data: unknown;
}

interface CacheFile {
  format: number;
  namespaces: Record<string, Record<string, Entry>>;
  generation?: string;
}

type Update = [namespace: string, file: string, entry: Entry | null];
const journalLimit = 256 * 1024;

export class Cache {
  private readonly updates = new Map<string, Update>();
  private journalBytes = 0;

  private constructor(
    private readonly file: string,
    private readonly content: CacheFile,
  ) {}

  static load(cacheDir: string): Cache {
    const file = path.join(cacheDir, "cache.json");
    const content: CacheFile = { format: FORMAT, namespaces: {} };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CacheFile>;
      if (parsed.format === FORMAT && parsed.namespaces && typeof parsed.namespaces === "object") {
        content.namespaces = parsed.namespaces;
        if (typeof parsed.generation === "string" && /^[0-9a-f-]{36}$/.test(parsed.generation)) {
          content.generation = parsed.generation;
        }
      }
    } catch {
      if (existsSync(file)) {
        warnings.add("cache: .blastradius/cache.json could not be read; ignoring it and rebuilding.");
      }
    }
    const cache = new Cache(file, content);
    const journal = cache.journal();
    if (journal) {
      try {
        const bytes = readFileSync(journal, "utf8");
        cache.journalBytes = Buffer.byteLength(bytes);
        for (const line of bytes.split("\n")) {
          if (!line) continue;
          try {
            const updates: unknown = JSON.parse(line);
            if (Array.isArray(updates)) for (const update of updates) {
              if (Array.isArray(update) && typeof update[0] === "string" && typeof update[1] === "string") {
                cache.apply(update as Update);
              }
            }
          } catch { /* A partial cache record is disposable. */ }
        }
      } catch { /* No updates since the snapshot. */ }
    }
    return cache;
  }

  private journal(): string | undefined {
    return this.content.generation && `${this.file}.${this.content.generation}.updates`;
  }

  private apply([namespace, file, entry]: Update): void {
    if (namespace === "__proto__" || namespace === "constructor" || namespace === "prototype" || file === "__proto__") return;
    const entries = this.content.namespaces[namespace] ??= {};
    if (entry === null) delete entries[file];
    else if (entry && typeof entry.hash === "string") entries[file] = entry;
  }

  private change(update: Update): void {
    this.apply(update);
    this.updates.set(JSON.stringify(update.slice(0, 2)), update);
  }

  /** Cached data for this file, only if its content hash still matches. */
  get(namespace: string, relPath: string, hash: string): unknown {
    const entry = this.content.namespaces[namespace]?.[relPath];
    return entry && entry.hash === hash ? entry.data : undefined;
  }

  set(namespace: string, relPath: string, hash: string, data: unknown): void {
    this.change([namespace, relPath, { hash, data }]);
  }

  /** Drop entries for files that no longer exist. */
  prune(namespace: string, livePaths: Iterable<string>): void {
    const ns = this.content.namespaces[namespace];
    if (!ns) return;
    const live = new Set(livePaths);
    for (const p of Object.keys(ns)) {
      if (!live.has(p)) {
        this.change([namespace, p, null]);
      }
    }
  }

  /** Atomic write (temp file + rename). Failures are swallowed: caching is best effort. */
  save(): boolean {
    if (!this.updates.size) return true;
    try {
      const journal = this.journal();
      const delta = "\n" + JSON.stringify([...this.updates.values()]) + "\n";
      const bytes = Buffer.byteLength(delta);
      if (journal && this.journalBytes + bytes <= journalLimit) {
        appendFileSync(journal, delta);
        this.journalBytes += bytes;
        this.updates.clear();
        return true;
      }
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      const generation = randomUUID();
      writeFileSync(tmp, JSON.stringify({ ...this.content, generation }));
      renameSync(tmp, this.file);
      this.content.generation = generation;
      this.journalBytes = 0;
      this.updates.clear();
      if (journal) {
        try { rmSync(journal, { force: true }); } catch { /* It belongs to the previous snapshot. */ }
      }
      return true;
    } catch {
      warnings.add("cache: .blastradius cannot be written; continuing without a cache.");
      return false;
    }
  }
}
