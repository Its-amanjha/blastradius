import path from "node:path";

/** Convert any native path to forward slashes. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Root-relative posix path for an absolute path. */
export function relPosix(root: string, abs: string): string {
  return toPosix(path.relative(root, abs));
}

/** True when `abs` is `root` or inside it. */
export function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Comparison key for a relative path. Windows and default macOS file systems are
 * case-insensitive, so two spellings of one file must collapse to one key there.
 */
export function pathKey(relPath: string, platform: NodeJS.Platform = process.platform): string {
  const p = toPosix(relPath);
  return platform === "win32" || platform === "darwin" ? p.toLowerCase() : p;
}

/** Deterministic string ordering independent of locale. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
