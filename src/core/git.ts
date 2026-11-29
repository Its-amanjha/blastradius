import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileDiff } from "./adapter.js";
import { parseUnifiedDiff } from "./diff.js";
import { compareStrings } from "./paths.js";
import { runCommand, type RunResult } from "./proc.js";

/** git's well-known empty tree: lets a 0-commit repo diff "against nothing". */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * All git calls pin the settings that would otherwise change the output format:
 * no path quoting of non-ASCII, explicit a/ b/ prefixes, no external diff tool, no color.
 */
function git(cwd: string, args: string[], input?: string): RunResult {
  return runCommand("git", ["-c", "core.quotepath=off", "-c", "color.ui=false", ...args], { cwd, input });
}

export function gitAvailable(): boolean {
  return git(process.cwd(), ["--version"]).ok;
}

/** Repo top-level for `dir`, or null when not inside a work tree (or git is missing). */
export function repoRoot(dir: string): string | null {
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok ? path.resolve(r.stdout.trim()) : null;
}

export function headSha(root: string): string | null {
  const r = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return r.ok ? r.stdout.trim() : null;
}

export function isDirty(root: string): boolean {
  const r = git(root, ["status", "--porcelain", "--untracked-files=normal", "--", "."]);
  return r.ok && r.stdout.trim().length > 0;
}

function splitZ(s: string): string[] {
  return s.split("\0").filter(Boolean);
}

/** Tracked + untracked-not-ignored files under `root`, posix, relative to `root`. Null on failure. */
export function listFiles(root: string): string[] | null {
  const r = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."]);
  if (!r.ok) return null;
  return [...new Set(splitZ(r.stdout))].sort(compareStrings);
}

export function untrackedFiles(root: string): string[] {
  const r = git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
  return r.ok ? splitZ(r.stdout).sort(compareStrings) : [];
}

/**
 * Working tree (staged + unstaged) vs `ref`, plus untracked files as whole-file adds.
 * A repo with no commits diffs against the empty tree. Paths are relative to `root`.
 */
export function diffAgainst(root: string, ref = "HEAD"): FileDiff[] {
  const base = ref === "HEAD" && headSha(root) === null ? EMPTY_TREE : ref;
  const r = git(root, [
    "diff", "-U0", "--no-ext-diff", "--no-color", "--ignore-cr-at-eol", "-M",
    "--src-prefix=a/", "--dst-prefix=b/", "--relative", base, "--", ".",
  ]);
  if (!r.ok) throw new Error(`git diff against ${base} failed: ${r.stderr.trim() || r.error || "unknown error"}`);
  const diffs = parseUnifiedDiff(r.stdout);

  for (const file of untrackedFiles(root)) {
    let lines = 0;
    try {
      const text = readFileSync(path.join(root, file), "utf8");
      lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    } catch {
      // unreadable: still report the file, with no hunks
    }
    diffs.push({
      file,
      status: "untracked",
      hunks: lines > 0 ? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines }] : [],
    });
  }
  return diffs.sort((a, b) => compareStrings(a.file, b.file));
}

/** File content at `ref`, or null if it did not exist there. */
export function showFile(root: string, ref: string, relPath: string): string | null {
  const r = git(root, ["show", `${ref}:./${relPath}`]);
  return r.ok ? r.stdout : null;
}
