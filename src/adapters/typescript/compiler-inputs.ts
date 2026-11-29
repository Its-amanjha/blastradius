import { readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { FileStamps } from "../../core/file-stamps.js";

import { inputStamp, matchesInputs, type Inputs } from "./cached-state.js";

/** Memoize compiler I/O and record inputs that can change resolution or types. */
export class CompilerInputs {
  private readonly seen = new Set<string>();
  private readonly listings = new Set<string>();
  private readonly directoryEntries = new Map<string, Set<string> | null>();

  constructor(private readonly stamps: FileStamps) {}

  readonly host = {
    ...ts.sys,
    fileExists: this.memo(file => this.stamps.get(file)?.isFile() ?? false),
    directoryExists: this.memo(file => this.stamps.get(file)?.isDirectory() ?? false),
    readFile: this.memo(file => this.stamps.get(file)?.isFile() ? ts.sys.readFile(file) : undefined),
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
        this.stamps.get(key);
        values.set(key, read(key));
      }
      return values.get(key)!;
    };
  }
}
