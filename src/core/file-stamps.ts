import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

export class FileStamps {
  private readonly stats = new Map<string, ReturnType<typeof statSync> | undefined>();

  readonly requested = new Set<string>();

  async prefetch(files: Iterable<string>, remember = true): Promise<void> {
    const paths = new Set([...files].map(file => path.resolve(file)));
    if (remember) for (const file of paths) this.requested.add(file);
    const pending = [...paths].filter(file => !this.stats.has(file));
    for (let i = 0; i < pending.length; i += 128) {
      await Promise.all(pending.slice(i, i + 128).map(async file => {
        const value = await stat(file).catch(() => undefined);
        if (!this.stats.has(file)) this.stats.set(file, value);
      }));
    }
  }

  invalidate(file: string): void {
    this.stats.delete(path.resolve(file));
  }

  get(file: string) {
    const key = path.resolve(file);
    if (!this.stats.has(key)) {
      try {
        this.stats.set(key, statSync(key, { throwIfNoEntry: false }));
      } catch {
        this.stats.set(key, undefined);
      }
    }
    return this.stats.get(key);
  }

  stamp(file: string): string | null {
    const s = this.get(file);
    return s ? [s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs].join(":") : null;
  }
}
