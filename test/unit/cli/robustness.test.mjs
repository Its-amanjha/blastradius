import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { run, runCommand } from "../../../dist/core/proc.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const longPrefix = process.platform === "win32" ? "\\\\?\\" : "";

function temp(t, prefix = "br robustness ") {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  // Windows can hold a handle on the folder for a moment after the child exits; a cleanup
  // failure is not a test failure.
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  });
  return root;
}

/** Compare paths after resolving symlinks and Windows short names (`RUNNER~1`). */
function same(p) {
  return realpathSync.native(path.resolve(p));
}

function git(root, ...args) {
  const result = runCommand("git", args, { cwd: root, timeoutMs: 120000 });
  assert.ok(result.ok, `${args.join(" ")}: ${result.stderr || result.stdout || result.error}`);
  return result;
}

function br(root, ...args) {
  return run(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 180000 });
}

function repo(t, name, files = { "a.ts": "export function a() { return 1; }\n" }) {
  const root = temp(t, `br ${name} `);
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
  return root;
}

test("1: outside a git repository, changed needs git while map, uses and doctor work", (t) => {
  const root = temp(t);
  writeFileSync(path.join(root, "a.ts"), "export function a() { return 1; }\n");
  const changed = br(root, "changed");
  assert.equal(changed.status, 3);
  assert.match(changed.stderr, /^blastradius: No Git repository found[^\r\n]*\n?$/);
  for (const args of [["map", "--json"], ["uses", "a.ts#a"], ["doctor"]]) {
    assert.equal(br(root, ...args).status, 0, args.join(" "));
  }
});

test("2: a git repo with no commits treats untracked files as changes", (t) => {
  const root = temp(t, "br no commits ");
  writeFileSync(path.join(root, "a.ts"), "export function a() { return 1; }\n");
  git(root, "init", "-q");
  const result = br(root, "changed", "--json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.changedFiles, ["a.ts"]);
  assert.equal(report.source.sha, null);
});

test("3: detached HEAD works and a missing ref gives one clear line", (t) => {
  const root = repo(t, "detached");
  git(root, "checkout", "-q", "--detach", "HEAD");
  assert.equal(br(root, "changed", "--json").status, 0);
  const bad = br(root, "changed", "--since", "v2.0");
  assert.equal(bad.status, 3, bad.stderr);
  assert.match(bad.stderr, /^blastradius: --since v2\.0: no such ref\.[^\r\n]*\n?$/);
});

test("4: a shallow clone names the missing history", (t) => {
  const source = repo(t, "shallow source");
  for (let i = 1; i <= 6; i++) {
    writeFileSync(path.join(source, "a.ts"), `export function a() { return ${i + 1}; }\n`);
    git(source, "add", ".");
    git(source, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", `c${i}`);
  }
  const clone = path.join(temp(t, "br shallow clone "), "clone");
  git(path.dirname(clone), "clone", "-q", "--depth", "1", `file://${source.replaceAll("\\", "/")}`, clone);
  const result = br(clone, "changed", "--since", "HEAD~5");
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /^blastradius: --since HEAD~5: history is shallow\.[^\r\n]*\n?$/);
});

test("5: a submodule and a subfolder analyse the right root", (t) => {
  const child = repo(t, "submodule child");
  const parent = path.join(temp(t, "br parent "), "parent");
  mkdirSync(parent, { recursive: true });
  writeFileSync(path.join(parent, "index.ts"), "export const rootSymbol = 1;\n");
  git(parent, "init", "-q");
  git(parent, "add", ".");
  git(parent, "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c",
    "protocol.file.allow=always", "submodule", "add", "-q", child, "lib/dep");
  git(parent, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "parent");

  const fromParent = JSON.parse(br(parent, "changed", "--json").stdout);
  assert.equal(same(fromParent.source.root), same(path.resolve(parent)));
  assert.ok(!fromParent.changedFiles.some((file) => file.startsWith("lib/dep/")));
  const fromFolder = JSON.parse(br(path.join(parent, "lib"), "changed", "--json").stdout);
  assert.equal(same(fromFolder.source.root), same(path.resolve(parent)));
  const inside = JSON.parse(br(path.join(parent, "lib", "dep"), "changed", "--json").stdout);
  assert.equal(same(inside.source.root), same(path.resolve(parent, "lib", "dep")));
});

test("6: spaces, non-ASCII names and long paths are found", (t) => {
  const root = repo(t, "paths", {
    "odd dir/a file.ts": "export function spaced() { return 1; }\n",
    "café/naïve.py": "def naive(): return 1\n",
    "目录/文件.ts": "export function cjk() { return 1; }\n",
  });
  let deep = root;
  const segment = "s" + "x".repeat(28);
  for (let i = 0; i < 10; i++) {
    deep = path.join(deep, segment);
    mkdirSync(longPrefix + deep, { recursive: true });
  }
  const file = path.join(deep, "deep.ts");
  writeFileSync(longPrefix + file, "export function deep() { return 1; }\n");
  git(root, "-c", "core.longpaths=true", "add", "-A");
  git(root, "-c", "core.longpaths=true", "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "deep");
  const result = br(root, "map", "--json");
  assert.equal(result.status, 0, result.stderr);
  const graph = JSON.parse(result.stdout);
  const ids = graph.nodes.map((node) => node.id);
  for (const id of ["odd dir/a file.ts", "目录/文件.ts"]) assert.ok(ids.includes(id), id);
  assert.ok(ids.some((id) => id.endsWith("/deep.ts")), "deep path missing");
  if (process.platform === "win32") {
    assert.ok(path.relative(root, file).length > 260, "expected a path over 260 characters");
  }
});

test("7: an unwritable cache keeps the answer and warns once", (t) => {
  const root = temp(t, "br cache off ");
  writeFileSync(path.join(root, "a.ts"), "export function a() { return 1; }\n");
  writeFileSync(path.join(root, ".blastradius"), "not a directory\n");
  git(root, "init", "-q");
  const result = br(root, "changed");
  assert.equal(result.status, 0);
  // The coverage tip is advice, not a warning.
  assert.equal(result.stderr.trim().split(/\r?\n/).filter((line) => !line.startsWith("Tip:")).length, 1);
  assert.match(result.stderr, /cache: \.blastradius cannot be written/);
  assert.match(result.stdout, /a\.ts/);
});

test("8: corrupt cache files are ignored with one warning each", (t) => {
  const root = repo(t, "corrupt cache");
  mkdirSync(path.join(root, ".blastradius"), { recursive: true });
  writeFileSync(path.join(root, ".blastradius", "cache.json"), "{ broken\n");
  writeFileSync(path.join(root, ".blastradius", "coverage-map.json"), "{ broken\n");
  const result = br(root, "changed");
  assert.equal(result.status, 0);
  const lines = result.stderr.trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.ok(lines.some((line) => line.includes("cache.json could not be read")));
  assert.ok(lines.some((line) => line.includes("coverage-map.json could not be read")));
});

test("9: empty, unsupported and binary-only repos say nothing to analyse", (t) => {
  const empty = temp(t, "br empty ");
  git(empty, "init", "-q");
  git(empty, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "init");
  const unsupported = repo(t, "unsupported", { "README.md": "no source here\n" });
  const binary = temp(t, "br binary ");
  writeFileSync(path.join(binary, "image.bin"), Buffer.from([0, 1, 2, 255]));
  git(binary, "init", "-q");
  git(binary, "add", "-A");
  git(binary, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
  for (const root of [empty, unsupported, binary]) {
    const result = br(root, "changed");
    assert.equal(result.status, 0, root);
    assert.equal(result.stdout.trim(), "Nothing to analyse: no supported files or changes.");
  }
});

test("10: an interrupt leaves no stack trace and no half-written cache", (t) => {
  const root = repo(t, "interrupt");
  for (let i = 0; i < 120; i++) {
    writeFileSync(path.join(root, `f${i}.ts`), `export function f${i}() { return ${i}; }\n`);
  }
  const child = spawn(process.execPath, [cli, "changed", "--json"], { cwd: root, shell: false, windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", () => {});
  setTimeout(() => child.kill("SIGINT"), 300);
  return new Promise((resolve) => {
    child.on("exit", () => {
      assert.doesNotMatch(stderr, /at [\w.]+ \(/);
      const cacheDir = path.join(root, ".blastradius");
      const leftovers = exists(cacheDir) ? readdirSync(cacheDir).filter((name) => name.includes(".tmp")) : [];
      assert.deepEqual(leftovers, []);
      resolve();
    });
  });
});

function exists(dir) {
  try { readdirSync(dir); return true; } catch { return false; }
}
