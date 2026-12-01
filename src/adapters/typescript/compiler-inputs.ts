import { readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { FileStamps } from "../../core/file-stamps.js";

import { inputStamp, matchesInputs, type Inputs } from "./cached-state.js";

/** Memoize compiler I/O and record inputs that can change resolution or types. */
export class CompilerInputs {
  private readonly seen = new Set<string>();
  private readonly listings = new Set<string>();
  private readonly directoryEntries = new Map<string, Set<string> | null>();
  private readonly historicalDirectories = new Set<string>();

  constructor(private readonly stamps: FileStamps,
    private readonly historical = new Map<string, string>(), private readonly excluded = new Set<string>()) {
    for (const file of historical.keys()) {
      for (let dir = path.dirname(file); !this.historicalDirectories.has(dir); dir = path.dirname(dir)) {
        this.historicalDirectories.add(dir);
        if (dir === path.dirname(dir)) break;
      }
    }
  }

  readonly contentInputs = new Set<string>();
  private readonly sourceTexts = new Map<string, string | undefined>();

  async prefetchDirectories(root: string, files: Iterable<string>): Promise<void> {
    const dirs = new Set([root]);
    for (const file of files) {
      let dir = path.dirname(file);
      while (!dirs.has(dir)) {
        const relative = path.relative(root, dir);
        if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) break;
        dirs.add(dir);
        dir = path.dirname(dir);
      }
    }
    // Date the snapshot before reading its directory listings so a later
    // matching check can detect newly created files.
    await this.stamps.prefetch(dirs, false);
    const pending = [...dirs].filter(dir => this.stamps.get(dir)?.isDirectory());
    for (let offset = 0; offset < pending.length; offset += 64) {
      await Promise.all(pending.slice(offset, offset + 64).map(async dir => {
        try {
          this.directoryEntries.set(dir, new Set((await readdir(dir)).map(name => this.caseKey(name))));
        } catch { /* fall back to point probes on an incomplete listing */ }
      }));
    }
  }

  async prefetchSources(files: Iterable<string>): Promise<void> {
    await Promise.all([...files].map(async file => {
      const key = path.resolve(file);
      if (this.sourceTexts.has(key) || this.historical.has(key) || this.excluded.has(key) ||
        !this.stamps.get(key)?.isFile()) return;
      const bytes = this.stamps.takeContent(key) ?? await readFile(key).catch(() => undefined);
      if (!bytes || bytes[0] === 0xfe || bytes[0] === 0xff) return;
      const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      this.sourceTexts.set(key, bytes.toString("utf8", bom ? 3 : 0));
    }));
  }

  readonly host = {
    ...ts.sys,
    fileExists: this.memo(file => !this.excluded.has(file) && (this.historical.has(file) || (this.stamps.get(file)?.isFile() ?? false))),
    directoryExists: this.memo(file => this.historicalDirectories.has(file) || (this.stamps.get(file)?.isDirectory() ?? false)),
    readFile: this.memo(file => {
      this.contentInputs.add(file);
      return this.readSource(file);
    }),
    realpath: ts.sys.realpath ? this.memo(file => {
      const result = ts.sys.realpath!(file);
      if (path.resolve(result) !== file) this.listings.add(path.dirname(file));
      return result;
    }) : undefined,
    getDirectories: this.memo(dir => {
      this.listings.add(dir);
      const directories: string[] = [];
      // Enumeration can also change when a dangling link starts pointing at a directory.
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) directories.push(entry.name);
          else if (entry.isSymbolicLink()) {
            const file = path.join(dir, entry.name);
            this.seen.add(file);
            if (this.stamps.get(file)?.isDirectory()) directories.push(entry.name);
          }
        }
      } catch { /* an absent directory is recorded by the memo wrapper */ }
      return directories.sort();
    }),
  };

  /** Discovered source bytes are already covered by the inventory hash. */
  readSource(file: string): string | undefined {
    const key = path.resolve(file);
    if (this.excluded.has(key)) return undefined;
    if (this.historical.has(key)) return this.historical.get(key);
    if (this.sourceTexts.has(key)) return this.sourceTexts.get(key);
    const bytes = this.stamps.takeContent(key);
    // Delegate UTF-16 decoding to the compiler host.
    const bom = bytes?.[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const text = bytes && bytes[0] !== 0xfe && bytes[0] !== 0xff ?
      bytes.toString("utf8", bom ? 3 : 0) : this.stamps.get(key)?.isFile() ? ts.sys.readFile(key) : undefined;
    this.sourceTexts.set(key, text);
    return text;
  }

  matches(inputs: Inputs): boolean {
    return matchesInputs(this.stamps, inputs);
  }

  snapshot(previous: Inputs = []): Inputs {
    const exact = new Map<string, string | null>();
    const missing = new Map<string, Set<string>>();
    for (const [file, stamp, names] of previous) {
      if (names) missing.set(file, new Set(names));
      else exact.set(file, stamp);
    }
    for (const file of new Set([...this.seen, ...this.listings])) {
      const metadata = this.stamps.get(file);
      if (metadata) {
        const strict = this.listings.has(file) || (exact.has(file) && !exact.get(file)?.startsWith("dir:"));
        exact.set(file, inputStamp(this.stamps, file, strict));
      } else {
        const absent = this.guardMissing(file);
        if (absent) {
          const [parent, name] = absent;
          const names = missing.get(parent) ?? new Set<string>();
          names.add(name);
          missing.set(parent, names);
        } else {
          exact.set(file, null);
        }
      }
    }
    return [...exact, ...Array.from(missing, ([dir, names]): Inputs[number] =>
      [dir, this.stamps.stamp(dir), [...names]])];
  }

  private guardMissing(file: string): [string, string] | undefined {
    const parent = path.dirname(file);
    if (parent === file) return undefined;
    const stat = this.stamps.get(parent);
    if (!stat) return this.guardMissing(parent);
    if (!stat.isDirectory()) return undefined;

    if (!this.directoryEntries.has(parent)) {
      try {
        this.directoryEntries.set(parent, new Set(readdirSync(parent).map(name => this.caseKey(name))));
      } catch {
        this.directoryEntries.set(parent, null);
      }
    }
    const name = path.basename(file);
    const entries = this.directoryEntries.get(parent);
    // Keep dangling links as exact probes since their targets can appear
    // without changing the directory containing the link.
    if (entries && !entries.has(this.caseKey(name))) return [parent, name];
    return undefined;
  }

  private caseKey(name: string): string {
    return ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase();
  }

  private memo<T>(read: (file: string) => T): (file: string) => T {
    const values = new Map<string, T>();
    return file => {
      const key = path.resolve(file);
      if (!values.has(key)) {
        this.seen.add(key);
        const siblings = this.directoryEntries.get(path.dirname(key));
        const name = path.basename(key);
        // Windows short names and alternate stream paths may have no exact
        // directory entry of their own.
        const aliases = !ts.sys.useCaseSensitiveFileNames && /[~:]|[. ]$/.test(name);
        if (!aliases && siblings && !siblings.has(this.caseKey(name))) this.stamps.rememberMissing(key);
        this.stamps.get(key);
        values.set(key, read(key));
      }
      return values.get(key)!;
    };
  }
}
