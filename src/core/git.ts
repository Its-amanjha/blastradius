import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileDiff } from "./adapter.js";
import { parseUnifiedDiff } from "./diff.js";
import { compareStrings } from "./paths.js";
import { run, runCommand, which, type RunResult } from "./proc.js";

/** git's well-known empty tree: lets a 0-commit repo diff "against nothing". */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * All git calls pin the settings that would otherwise change the output format:
 * no path quoting of non-ASCII, explicit a/ b/ prefixes, no external diff tool, no color.
 */
export type GitRunner = (cwd: string, args: string[]) => RunResult;

const gitArgs = (args: string[]): string[] =>
  ["-c", "core.quotepath=off", "-c", "color.ui=false", ...args];

const git: GitRunner = (cwd, args) => runCommand("git", gitArgs(args), { cwd });

export function createGitRunner(): GitRunner {
  const exe = which("git");
  return (cwd, args) => exe ? run(exe, gitArgs(args), { cwd }) :
    { ok: false, status: null, stdout: "", stderr: "", error: "git: not found on PATH" };
}

export function gitAvailable(): boolean {
  return git(process.cwd(), ["--version"]).ok;
}

/** Repo top-level for `dir`, or null when not inside a work tree (or git is missing). */
export function repoRoot(dir: string, execute = git): string | null {
  const r = execute(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok ? path.resolve(r.stdout.trim()) : null;
}

export function headSha(root: string, execute = git): string | null {
  const r = execute(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return r.ok ? r.stdout.trim() : null;
}

export function isDirty(root: string, execute = git): boolean {
  const r = execute(root, ["status", "--porcelain", "--untracked-files=normal", "--", "."]);
  return r.ok && r.stdout.trim().length > 0;
}

function splitZ(s: string): string[] {
  return s.split("\0").filter(Boolean);
}

/** Tracked + untracked-not-ignored files under `root`, posix, relative to `root`. Null on failure. */
export function listFiles(root: string, untracked?: string[], execute = git): string[] | null {
  const modes = untracked ? ["--cached"] : ["--cached", "--others", "--exclude-standard"];
  const r = execute(root, ["ls-files", ...modes, "-z", "--", "."]);
  if (!r.ok) return null;
  return [...new Set([...splitZ(r.stdout), ...(untracked ?? [])])].sort(compareStrings);
}

export function untrackedFiles(root: string, execute = git): string[] {
  const r = execute(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]);
  return r.ok ? splitZ(r.stdout).sort(compareStrings) : [];
}

/**
 * Working tree (staged + unstaged) vs `ref`, plus untracked files as whole-file adds.
 * A repo with no commits diffs against the empty tree. Paths are relative to `root`.
 */
export function diffAgainst(root: string, ref = "HEAD", state?: WorkingTree, execute = git): FileDiff[] {
  const base = ref === "HEAD" ? (state ? state.sha : headSha(root, execute)) ?? EMPTY_TREE : ref;
  const r = execute(root, [
    "diff", "-U0", "--no-ext-diff", "--no-color", "--ignore-cr-at-eol", "-M",
    "--src-prefix=a/", "--dst-prefix=b/", "--relative", base, "--", ".",
  ]);
  if (!r.ok) throw new Error(`git diff against ${base} failed: ${r.stderr.trim() || r.error || "unknown error"}`);
  const diffs = parseUnifiedDiff(r.stdout);

  for (const file of state?.untracked ?? untrackedFiles(root, execute)) {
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
export function showFile(root: string, ref: string, relPath: string, execute = git): string | null {
  const r = execute(root, ["show", `${ref}:./${relPath}`]);
  return r.ok ? r.stdout : null;
}

interface WorkingTree {
  sha: string | null;
  dirty: boolean;
  untracked: string[];
}

/** One status query supplies the revision, dirty flag and untracked inventory. */
export function workingTree(root: string, execute = git): WorkingTree | undefined {
  const result = execute(root, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z", "--", "."]);
  if (!result.ok) return undefined;
  let sha: string | null = null;
  let dirty = false;
  const untracked: string[] = [];
  const entries = splitZ(result.stdout);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.startsWith("# branch.oid ")) {
      const oid = entry.slice("# branch.oid ".length);
      if (oid !== "(initial)") sha = oid;
    } else if (entry.startsWith("? ")) {
      const file = entry.slice(2);
      if (file.startsWith(".blastradius/")) continue;
      untracked.push(file);
      dirty = true;
    } else if (!entry.startsWith("# ")) {
      dirty = true;
      if (entry.startsWith("2 ")) i++; // A rename has a second NUL-delimited pathname.
    }
  }
  return { sha, dirty, untracked };
}
