import { test, after } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createGoAdapter } from "../../../dist/adapters/go/index.js";
import { brgoInput, cachedHelperHash, ensureBrgo, helperDir, helperSourcesHash } from "../../../dist/adapters/go/brgo.js";
import { goList } from "../../../dist/adapters/go/list.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const FIXTURES = path.join(REPO, "test", "fixtures");
const HELPER_TESTDATA = path.join(REPO, "helpers", "go", "testdata", "service");
// Optional real-repo speed check: set BLASTRADIUS_M9_ROOT to the folder holding the echo clone.
const ECHO = path.join(process.env.BLASTRADIUS_M9_ROOT ?? path.join(REPO, ".no-m9-root"), "echo");
// These tests need a working Go compiler; BLASTRADIUS_GO is authoritative in the degraded job.
const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";

function temp(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return dir;
}

// One shared cache for all tests that need brgo: a fresh module-level cache per test
// would rebuild the helper several times and makes the suite slow and flaky.
const SHARED_CACHE = temp("brgo-shared ");
after(() => rmSync(SHARED_CACHE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test("helper source fingerprint is reused and invalidated when a source changes", t => {
  const root = temp("brgo-source-stamp ");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const cache = path.join(root, "cache");
  const source = path.join(root, "main.go");
  writeFileSync(source, "package main\n");
  const original = cachedHelperHash(root, cache);
  assert.equal(cachedHelperHash(root, cache), original);
  writeFileSync(source, "package main\nfunc main() {}\n");
  assert.notEqual(cachedHelperHash(root, cache), original);
});

function goFiles(dir, out = [], root = dir) {
  for (const name of readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    if (statSync(abs).isDirectory()) goFiles(abs, out, root);
    else if (name.endsWith(".go")) {
      out.push({ path: path.relative(root, abs).split(path.sep).join("/"), abs, hash: "test" });
    }
  }
  return out;
}

function warnings() {
  const list = [];
  return { list, warn: (message) => list.push(message) };
}

test("brgo input contains in-module packages only; external imports stay stubs", () => {
  const input = brgoInput({
    ImportPath: "example.com/basic/internal/api",
    Dir: "E:/proj/internal/api",
    Name: "api",
    GoFiles: ["api.go"],
    Imports: ["example.com/basic/internal/cart", "example.com/basic", "net/http", "reflect", "github.com/other/mod"],
  }, "example.com/basic");
  assert.deepEqual(input.imports, ["example.com/basic/internal/cart", "example.com/basic"]);
  assert.equal(input.importPath, "example.com/basic/internal/api");
});

test("brgo is built once, named by source hash + Go version, and reused", { skip: goSkip }, () => {
  const cacheDir = temp("brgo-cache ");
  try {
    const toolchain = resolveGo().toolchain;
    assert.ok(toolchain, "Go toolchain is required for this test");
    const first = ensureBrgo(toolchain, helperDir(), cacheDir);
    const second = ensureBrgo(toolchain, helperDir(), cacheDir);
    assert.equal(first.built, true);
    assert.equal(second.built, false);
    assert.equal(first.exe, second.exe);
    assert.match(path.basename(first.exe), new RegExp(`^brgo-${first.hash}-`));
    assert.ok(first.ms > 0, `first build took ${first.ms}ms`);
    assert.equal(second.ms, 0);
    console.log(`brgo first build ${first.ms.toFixed(1)}ms, reuse ${second.ms.toFixed(1)}ms (${helperSourcesHash(helperDir())})`);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("cold module cache: graph is still produced, warn appears, cache stays empty", { skip: goSkip }, async (t) => {
  const root = realpathSync(temp("brgo-cold "));
  const cacheDir = SHARED_CACHE;
  const moduleCache = path.join(root, "empty-gomodcache");
  try {
    cpSync(HELPER_TESTDATA, root, { recursive: true });
    mkdirSync(moduleCache, { recursive: true });
    const env = {
      SystemRoot: process.env.SystemRoot ?? "",
      PATH: process.env.PATH ?? "",
      TMP: process.env.TMP ?? tmpdir(),
      LOCALAPPDATA: cacheDir,
      // Linux/macOS: Go needs HOME (or GOCACHE) for its build cache, or every go build fails.
      HOME: process.env.HOME ?? tmpdir(),
      GOCACHE: path.join(cacheDir, "go-build"),
      GOMODCACHE: moduleCache,
    };
    const toolchain = resolveGo(env).toolchain;
    if (!toolchain) {
      t.skip("go toolchain unavailable in this environment");
      return;
    }
    const listed = goList(root, toolchain, env);
    t.diagnostic(`cold go list: ok=${listed.ok} ms=${listed.ms.toFixed(1)} packages=${JSON.stringify(
      listed.packages.map((pkg) => ({
        importPath: pkg.ImportPath,
        dir: pkg.Dir,
        goFiles: pkg.GoFiles ?? [],
        error: pkg.Error?.Err ?? null,
      })),
    )}`);
    const adapter = createGoAdapter(env, { cacheDir });
    const files = goFiles(root);
    const messages = warnings();
    const ctx = { root, cacheDir, runnerGateOpen: false, warn: messages.warn };
    const module = await adapter.moduleGraph(files, ctx);
    const symbol = await adapter.resolveUses(["main.go#handler"], files, ctx);
    assert.ok(module.nodes.length > 0, "package graph must survive a cold module cache");
    assert.ok(module.nodes.some((node) => node.kind === "package"));
    assert.ok(symbol.nodes.some((node) => node.id === "cart/cart.go#Total"),
      `cart/cart.go#Total missing; nodes=${JSON.stringify(symbol.nodes.map((n) => n.id))} warnings=${JSON.stringify(messages.list)}`);
    assert.ok(
      messages.list.includes("module cache cold; external packages not analysed"),
      `expected cold-cache warning, got ${JSON.stringify(messages.list)}`,
    );
    assert.deepEqual(readdirSync(moduleCache), [], "GOMODCACHE must stay empty");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("degraded mode: fresh env with no go, empty PATH and bogus ProgramFiles never throws", async (t) => {
  const root = path.join(FIXTURES, "go-basic");
  const nowhere = path.join(tmpdir(), "blastradius-no-go");
  const env = {
    SystemRoot: process.env.SystemRoot ?? "",
    PATH: "",
    ProgramFiles: path.join(nowhere, "ProgramFiles"),
    BLASTRADIUS_GO: path.join(nowhere, process.platform === "win32" ? "go.exe" : "go"),
  };
  // Standard Go locations are compiled into the resolver on macOS/Linux; if one of them
  // holds a Go toolchain, absence cannot be forced from the environment. Decide by probing,
  // not by platform, so the same test is honest everywhere.
  const found = resolveGo(env).toolchain;
  if (found) {
    t.skip(`a Go toolchain is installed in a standard location (${found.exe}); absence cannot be forced`);
    return;
  }
  const adapter = createGoAdapter(env, { cacheDir: temp("brgo-degraded ") });
  const files = goFiles(root);
  const messages = warnings();
  const ctx = { root, cacheDir: temp("brgo-degraded-ctx "), runnerGateOpen: false, warn: messages.warn };
  const graph = await adapter.moduleGraph(files, ctx);
  const symbol = await adapter.resolveUses([], files, ctx);
  assert.ok(graph.nodes.some((node) => node.kind === "package"));
  assert.ok(graph.edges.some((edge) => edge.kind === "imports" && edge.confidence === "inferred"));
  assert.ok(graph.nodes.some((node) => node.id === "internal/cart/cart.go"));
  assert.deepEqual(symbol, { nodes: [], edges: [], unverified: [] });
  assert.ok(messages.list.some((line) => line.includes("parse-only fallback")), JSON.stringify(messages.list));
  const caps = await adapter.capabilities();
  assert.equal(caps.available, false);
  assert.match(caps.degradedReason, /go unavailable/);
});

test("speed: go-checkout go list, brgo first build, reuse and analysis", { skip: goSkip }, async (t) => {
  const root = path.join(FIXTURES, "go-checkout");
  const cacheDir = SHARED_CACHE;
  try {
    const toolchain = resolveGo().toolchain;
    assert.ok(toolchain);
    const listed = goList(root, toolchain);
    t.diagnostic(`go-checkout go list: ${listed.ms.toFixed(1)}ms, ${listed.packages.length} packages`);
    const build = ensureBrgo(toolchain, helperDir(), cacheDir);
    t.diagnostic(`go-checkout brgo first build: ${build.ms.toFixed(1)}ms`);
    const reuse = ensureBrgo(toolchain, helperDir(), cacheDir);
    t.diagnostic(`go-checkout brgo reuse: ${reuse.ms.toFixed(1)}ms`);
    const files = goFiles(root);
    const ctx = { root, cacheDir, runnerGateOpen: false, warn: () => {} };
    const adapter = createGoAdapter(process.env, { cacheDir });
    const began = performance.now();
    const module = await adapter.moduleGraph(files, ctx);
    const symbol = await adapter.resolveUses(["internal/cart/cart.go#Total"], files, ctx);
    const ms = performance.now() - began;
    t.diagnostic(`go-checkout analysis: ${ms.toFixed(1)}ms, ${module.nodes.length} nodes, ${symbol.nodes.length} symbols, ${symbol.edges.length} edges`);
    assert.ok(symbol.nodes.some((node) => node.id === "internal/cart/cart.go#Total"));
  } finally {
    // cacheDir is shared by all Go tests in this file and removed in after().
  }
});

test("both go list and the adapter stay read-only on a real repo (echo)", { skip: goSkip }, async (t) => {
  if (!statSync(ECHO, { throwIfNoEntry: false })?.isDirectory()) {
    t.skip("echo fixture is not present on this machine");
    return;
  }
  const cacheDir = SHARED_CACHE;
  try {
    const toolchain = resolveGo().toolchain;
    assert.ok(toolchain);
    const listed = goList(ECHO, toolchain);
    t.diagnostic(`echo go list: ${listed.ms.toFixed(1)}ms, ${listed.packages.length} packages, ok=${listed.ok}`);
    const build = ensureBrgo(toolchain, helperDir(), cacheDir);
    t.diagnostic(`brgo first build: ${build.ms.toFixed(1)}ms`);
    const reuse = ensureBrgo(toolchain, helperDir(), cacheDir);
    t.diagnostic(`brgo reuse: ${reuse.ms.toFixed(1)}ms`);

    const files = goFiles(ECHO);
    const messages = warnings();
    const ctx = { root: ECHO, cacheDir, runnerGateOpen: false, warn: messages.warn };
    const adapter = createGoAdapter(process.env, { cacheDir });
    const began = performance.now();
    const module = await adapter.moduleGraph(files, ctx);
    const symbol = await adapter.resolveUses([], files, ctx);
    const ms = performance.now() - began;
    t.diagnostic(`echo analysis: ${ms.toFixed(1)}ms, ${module.nodes.length} nodes, ${module.edges.length} module edges, ${symbol.nodes.length} symbols, ${symbol.edges.length} symbol edges`);
    assert.ok(module.nodes.length > 0);
    assert.ok(files.length > 50);
  } finally {
    // cacheDir is shared by all Go tests in this file and removed in after().
  }
});

test("BLASTRADIUS_GO is authoritative: a missing path means Go is unavailable, with no fallback", () => {
  const r = resolveGo({ ...process.env, BLASTRADIUS_GO: path.join(tmpdir(), "no-such-dir", "go-missing") });
  assert.equal(r.toolchain, null);
  assert.ok(r.notes.some((n) => n.startsWith("BLASTRADIUS_GO")), JSON.stringify(r.notes));
});
