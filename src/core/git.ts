import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileDiff } from "./adapter.js";
import { parseUnifiedDiff } from "./diff.js";
import { compareStrings } from "./paths.js";
import { run, runAsync, runCommand, which, type RunResult } from "./proc.js";

/** git's well-known empty tree: lets a 0-commit repo diff "against nothing". */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * All git calls pin the settings that would otherwise change the output format:
 * no path quoting of non-ASCII, explicit a/ b/ prefixes, no external diff tool, no color.
 */
export type GitRunner = (cwd: string, args: string[], input?: string) => RunResult;

const gitArgs = (args: string[]): string[] =>
  ["--no-optional-locks", "-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.fsmonitor=false", ...args];

const git: GitRunner = (cwd, args, input) => runCommand("git", gitArgs(args), { cwd, input });

type AsyncGitRunner = (cwd: string, args: string[]) => Promise<RunResult>;

export function createGitRunner(): GitRunner & { asynchronous: AsyncGitRunner } {
  const exe = which("git");
  const missing: RunResult = { ok: false, status: null, stdout: "", stderr: "", error: "git: not found on PATH" };
  return Object.assign(
    (cwd: string, args: string[], input?: string) => exe ? run(exe, gitArgs(args), { cwd, input }) : missing,
    { asynchronous: (cwd: string, args: string[]) => exe ? runAsync(exe, gitArgs(args), { cwd }) : Promise.resolve(missing) },
  );
}

export function gitAvailable(): boolean {
  return git(process.cwd(), ["--version"]).ok;
}

/** Repo top-level for `dir`, or null when not inside a work tree (or git is missing). */
export function repoRoot(dir: string, execute = git): string | null {
  const r = execute(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok ? path.resolve(r.stdout.trim()) : null;
}

export async function repository(dir: string, execute: AsyncGitRunner):
  Promise<{ root: string; index: string; sha: string | null } | undefined> {
  const r = await execute(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "HEAD"]);
  const [root, index, oid] = r.stdout.trimEnd().split(/\r?\n/);
  if (root && index && (r.ok || oid === "HEAD")) {
    return { root: path.resolve(root), index: path.resolve(index), sha: oid && /^[a-f0-9]{40,64}$/.test(oid) ? oid : null };
  }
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
  return collectDiff(root, base, execute(root, diffArgs(base)), state?.untracked ?? untrackedFiles(root, execute));
}

function diffArgs(base: string): string[] {
  return ["diff", "-U0", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-cr-at-eol", "-M",
    "--src-prefix=a/", "--dst-prefix=b/", "--relative", base, "--", "."];
}

function collectDiff(root: string, base: string, r: RunResult, untracked: string[]): FileDiff[] {
  if (!r.ok) throw new Error(`git diff against ${base} failed: ${r.stderr.trim() || r.error || "unknown error"}`);
  const diffs = parseUnifiedDiff(r.stdout);

  for (const file of untracked) {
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
  return parseWorkingTree(execute(root, statusArgs));
}

const statusArgs = ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=all", "-z", "--", "."];

function parseWorkingTree(result: RunResult): WorkingTree | undefined {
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

/** Pin the default diff before overlapping the status and diff processes. */
export async function workingChanges(root: string, sha: string | null, ref: string | undefined,
  execute: ReturnType<typeof createGitRunner>, preferStatus = false): Promise<{ state?: WorkingTree; diffs: FileDiff[] }> {
  const status = execute.asynchronous(root, statusArgs);
  if (ref === undefined) return { state: parseWorkingTree(await status), diffs: [] };
  const base = ref === "HEAD" ? sha ?? EMPTY_TREE : ref;
  if (preferStatus && ref === "HEAD") {
    const state = parseWorkingTree(await status);
    if (state && !state.dirty) return { state, diffs: [] };
    const observed = state ? state.sha ?? EMPTY_TREE : base;
    return { state, diffs: collectDiff(root, observed, await execute.asynchronous(root, diffArgs(observed)),
      state?.untracked ?? untrackedFiles(root, execute)) };
  }
  const [rawStatus, rawDiff] = await Promise.all([status, execute.asynchronous(root, diffArgs(base))]);
  const state = parseWorkingTree(rawStatus);
  if (ref === "HEAD" && state && state.sha !== sha) {
    // HEAD moved between repository discovery and status. Use the observed baseline.
    return { state, diffs: diffAgainst(root, ref, state, execute) };
  }
  return { state, diffs: collectDiff(root, base, rawDiff, state?.untracked ?? untrackedFiles(root, execute)) };
}


/** Retrieve base blobs together, including paths with whitespace. */
export function showFiles(root: string, ref: string, files: string[], execute = git): Map<string, string> {
  if (!files.length) return new Map();
  const expressions = files.map(file => `${ref}:./${file}`);
  const result = execute(root, ["cat-file", "--batch", "-Z"], expressions.join("\0") + "\0");
  if (result.ok) {
    const bytes = Buffer.from(result.stdout);
    const blobs = new Map<string, string>();
    let offset = 0;
    let consumed = 0;
    for (const file of files) {
      const end = bytes.indexOf(0, offset);
      if (end < 0) break;
      const header = bytes.toString("utf8", offset, end);
      offset = end + 1;
      if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
        consumed++;
        continue;
      }
      const length = /^\S+ \w+ (\d+)$/.exec(header)?.[1];
      const size = length === undefined ? NaN : Number(length);
      if (!Number.isSafeInteger(size) || bytes[offset + size] !== 0) break;
      blobs.set(file, bytes.toString("utf8", offset, offset + size));
      offset += size + 1;
      consumed++;
    }
    if (offset === bytes.length && consumed === files.length) return blobs;
  }
  // Older Git lacks -Z, and the process wrapper decodes stdout as UTF-8.
  // Fall back when byte counts could not be recovered from that transport.
  const blobs = new Map<string, string>();
  for (const file of files) {
    const blob = showFile(root, ref, file, execute);
    if (blob !== null) blobs.set(file, blob);
  }
  return blobs;
}
