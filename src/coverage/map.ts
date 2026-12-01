import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FileDiff } from "../core/adapter.js";
import { hashFile } from "../core/discover.js";

export type CoverageLanguage = "python" | "go" | "typescript";
type Span = [start: number, end: number];
export interface CoverageHit {
  file: string;
  language: CoverageLanguage;
  reason: string;
}
export interface Observed {
  source: string;
  test: string;
  language: CoverageLanguage;
  id?: string;
  spans: Span[];
}
interface CoveredFile {
  hash: string;
  lineHash?: string;
  tests: Array<Omit<Observed, "source">>;
}
export interface CoverageMap {
  version: 1;
  files: Record<string, CoveredFile>;
}

export const coveragePath = (root: string) => path.join(root, ".blastradius", "coverage-map.json");
export const relative = (root: string, file: string): string | undefined => {
  const rel = path.relative(root, file).split(path.sep).join("/");
  return safePath(rel) ? rel : undefined;
};
function safePath(file: unknown): file is string {
  return typeof file === "string" && !!file && !/[\\:\0\r\n]/.test(file) &&
    !file.startsWith("/") && file.split("/").every(part => part && part !== "..");
}

export function buildMap(observed: Observed[], hashes: ReadonlyMap<string, string>): CoverageMap {
  const files: CoverageMap["files"] = Object.create(null);
  for (const { source, test, language, id, spans } of observed) {
    const hash = hashes.get(source);
    if (!hash || !safePath(source) || !safePath(test) || !spans.length) continue;
    const item = files[source] ??= { hash, tests: [] };
    const combined: Span[] = [];
    for (const [start, end] of spans.sort(([a], [b]) => a - b)) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) continue;
      const last = combined.at(-1);
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else combined.push([start, end]);
    }
    if (combined.length) item.tests.push({ test, language, ...(id ? { id } : {}), spans: combined });
  }
  return { version: 1, files };
}

export function saveCoverage(root: string, map: CoverageMap): number {
  const file = coveragePath(root);
  for (const [source, entry] of Object.entries(map.files)) {
    if (!safePath(source)) continue;
    try {
      const bytes = readFileSync(path.join(root, source));
      const text = bytes.toString("utf8");
      if (text.includes("\r\n") && Buffer.from(text).equals(bytes) &&
        createHash("sha1").update(bytes).digest("hex") === entry.hash) {
        entry.lineHash = createHash("sha1").update(text.replace(/\r\n/g, "\n")).digest("hex");
      }
    } catch { /* Keep the exact recorded hash for unreadable files. */ }
  }
  const content = JSON.stringify(map) + "\n";
  const temp = file + "." + process.pid + ".tmp";
  writeFileSync(temp, content);
  renameSync(temp, file);
  return Buffer.byteLength(content);
}

export function selectCoverage(root: string, diffs: readonly FileDiff[], languages: ReadonlySet<string>,
  warn: (text: string) => void): CoverageHit[] {
  let map: CoverageMap;
  let warned = false;
  const stale = () => {
    if (warned) return;
    warned = true;
    warn("Coverage map is stale or unreadable. Run br coverage collect to refresh it.");
  };
  try {
    map = JSON.parse(readFileSync(coveragePath(root), "utf8")) as CoverageMap;
    if (map?.version !== 1 || !map.files || typeof map.files !== "object") { stale(); return []; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") stale();
    return [];
  }
  const hits = new Map<string, { hit: CoverageHit; source: string; line: number }>();
  for (const diff of diffs) {
    if (!safePath(diff.file) || (diff.oldFile !== undefined && !safePath(diff.oldFile))) continue;
    const oldFile = diff.oldFile ?? diff.file;
    const currentEntry = Object.hasOwn(map.files, diff.file) ? map.files[diff.file] : undefined;
    const older = Object.hasOwn(map.files, oldFile) ? map.files[oldFile] : undefined;
    if (!currentEntry && !older) continue;
    const current = currentEntry ? hashFile(path.join(root, diff.file)) : null;
    // Git may store LF while the checked-out bytes used for collection are
    // CRLF. These exact hashes all describe the same line sequence.
    const oldHashes = new Set((diff.oldText === undefined ? [] :
      [diff.oldText, diff.oldText.replace(/\r\n/g, "\n"), diff.oldText.replace(/\r?\n/g, "\r\n")])
      .map(text => createHash("sha1").update(text).digest("hex")));
    const fresh = !!currentEntry && current !== null && currentEntry.hash === current;
    const data = fresh ? currentEntry : [older, currentEntry].find(item => item &&
      (oldHashes.has(item.hash) || (item.lineHash && oldHashes.has(item.lineHash))));
    if (!data) { if (older || currentEntry) stale(); continue; }
    if (!Array.isArray(data.tests)) { stale(); continue; }
    // `aligned`: line i of the range maps to current line `current + i`. Otherwise the
    // reason names the first line of the replacement.
    const ranges: Array<{ start: number; length: number; current: number; aligned: boolean }> = [];
    for (const h of diff.hunks) {
      if (fresh && h.newLines > 0) {
        ranges.push({ start: h.newStart, length: h.newLines, current: h.newStart, aligned: true });
      } else if (!fresh && h.oldLines > 0) {
        // The old lines are known exactly, so a test that ran any of them is evidence,
        // whatever replaced them. Pure additions carry no recorded evidence.
        ranges.push({ start: h.oldStart, length: h.oldLines, current: h.newLines > 0 ? h.newStart : h.oldStart,
          aligned: h.oldLines === h.newLines });
      }
    }
    for (const observation of data.tests) {
      if (!observation || !safePath(observation.test) || !languages.has(observation.language) ||
        !Array.isArray(observation.spans)) continue;
      const key = observation.language + "\0" + observation.test;
      const prior = hits.get(key);
      if (prior && prior.source !== diff.file) continue;
      let line = Infinity;
      for (const { start, length, current, aligned } of ranges) for (const span of observation.spans) {
        if (!Array.isArray(span) || !span.every(Number.isSafeInteger)) continue;
        const first = Math.max(start, span[0]);
        if (first <= Math.min(start + length - 1, span[1])) {
          line = Math.min(line, aligned ? current + first - start : current);
        }
      }
      if (Number.isFinite(line) && (!prior || line < prior.line)) hits.set(key, { source: diff.file, line,
        hit: { file: observation.test, language: observation.language, reason: `covers ${diff.file}:${line}` } });
    }
  }
  return [...hits.values()].map(item => item.hit);
}
