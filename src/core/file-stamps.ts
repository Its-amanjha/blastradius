import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

export class FileStamps {
  private readonly stats = new Map<string, ReturnType<typeof statSync> | undefined>();
  private readonly contents = new Map<string, Buffer>();
  private contentBytes = 0;

  readonly requested = new Set<string>();

  async prefetch(files: Iterable<string>, remember = true): Promise<void> {
    const paths = new Set([...files].map(file => path.resolve(file)));
    if (remember) for (const file of paths) this.requested.add(file);
    const pending = [...paths].filter(file => !this.stats.has(file));
    if (pending.length <= 16) {
      for (const file of pending) this.get(file);
      return;
    }
    for (let i = 0; i < pending.length; i += 128) {
      await Promise.all(pending.slice(i, i + 128).map(async file => {
        const value = await stat(file).catch(() => undefined);
        if (!this.stats.has(file)) this.stats.set(file, value);
      }));
    }
  }

  invalidate(file: string): void {
    this.stats.delete(path.resolve(file));
    this.takeContent(file);
  }

  rememberMissing(file: string): void {
    const key = path.resolve(file);
    if (!this.stats.has(key)) this.stats.set(key, undefined);
  }

  rememberContent(file: string, bytes: Buffer): void {
    if (this.contentBytes + bytes.length > 8 * 1024 * 1024 || this.contents.has(file)) return;
    this.contents.set(file, bytes);
    this.contentBytes += bytes.length;
  }

  takeContent(file: string): Buffer | undefined {
    const key = path.resolve(file);
    const bytes = this.contents.get(key);
    if (bytes) {
      this.contents.delete(key);
      this.contentBytes -= bytes.length;
    }
    return bytes;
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
