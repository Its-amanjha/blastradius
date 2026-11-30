import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diffAgainst, headSha, repoRoot, isDirty, listFiles } from "../../../dist/core/git.js";
import { discover } from "../../../dist/core/discover.js";
import { run, which } from "../../../dist/core/proc.js";

const hasGit = which("git") !== null;
const fixture = fileURLToPath(new URL("../../fixtures/polyglot-m1", import.meta.url));
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];

function git(cwd, ...args) {
  const r = run(which("git"), [...ID, ...args], { cwd });
  assert.equal(r.ok, true, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function tempRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "br git "));
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

const fakeAdapter = (id, ext) => ({ id, claims: (p) => p.endsWith(ext) });

test("0-commit repo: untracked files diff against the empty tree", { skip: !hasGit && "git missing" }, () => {
  const dir = tempRepo();
  try {
    writeFileSync(path.join(dir, "a.py"), "x = 1\ny = 2\n");
    assert.equal(headSha(dir), null);
    const d = diffAgainst(dir);
    assert.deepEqual(d.map((f) => [f.file, f.status]), [["a.py", "untracked"]]);
    assert.deepEqual(d[0].hunks, [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("staged, unstaged and untracked edits all appear; paths with spaces survive", { skip: !hasGit && "git missing" }, () => {
  const dir = tempRepo();
  try {
    mkdirSync(path.join(dir, "odd dir"));
    writeFileSync(path.join(dir, "odd dir", "cart.ts"), "a\nb\nc\n");
    writeFileSync(path.join(dir, "staged.go"), "package x\n");
    writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    writeFileSync(path.join(dir, "odd dir", "cart.ts"), "a\nB\nc\n"); // unstaged
    writeFileSync(path.join(dir, "staged.go"), "package x\n\nfunc F() {}\n");
    git(dir, "add", "staged.go"); // staged
    writeFileSync(path.join(dir, "new.py"), "print(1)\n"); // untracked
    writeFileSync(path.join(dir, "ignored.txt"), "nope\n"); // ignored
    assert.equal(isDirty(dir), true);
    const d = diffAgainst(dir);
    assert.deepEqual(
      d.map((f) => [f.file, f.status]),
      [
        ["new.py", "untracked"],
        ["odd dir/cart.ts", "modified"],
        ["staged.go", "modified"],
      ],
    );
    assert.deepEqual(d[1].hunks, [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }]);
    assert.ok(!listFiles(dir).includes("ignored.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("M1: per-language counts on the polyglot fixture, with and without git", { skip: !hasGit && "git missing" }, () => {
  const adapters = [fakeAdapter("typescript", ".ts"), fakeAdapter("python", ".py"), fakeAdapter("go", ".go")];
  const expectCounts = (d) => {
    const counts = Object.fromEntries([...d.byAdapter].map(([k, v]) => [k, v.length]));
    assert.deepEqual(counts, { typescript: 3, python: 2, go: 2 }); // .ts only: math, broken, odd dir/pad
    assert.equal(d.unclaimed, 4); // view.tsx, legacy.js, go.mod, README.md
  };
  const inRepo = discover(fixture, adapters);
  assert.equal(inRepo.usedGit, true);
  expectCounts(inRepo);
  assert.ok(inRepo.byAdapter.get("typescript").some((f) => f.path === "src/odd dir/pad.ts" && /^[0-9a-f]{40}$/.test(f.hash)));

  const copy = mkdtempSync(path.join(tmpdir(), "br-nogit-"));
  try {
    cpSync(fixture, copy, { recursive: true });
    if (repoRoot(copy) !== null) return; // temp dir inside a repo: walk not testable here
    const walked = discover(copy, adapters);
    assert.equal(walked.usedGit, false);
    expectCounts(walked);
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
