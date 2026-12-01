/**
 * Go module layouts: a `go.work` workspace, several modules below one root, and a
 * tree with no `go.mod` at all. Each layout must produce links, or one warning line
 * that says why it could not — never an empty result presented as fact.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createGoAdapter, describeGoLayout } from "../../../dist/adapters/go/index.js";
import { resolveGo } from "../../../dist/adapters/go/toolchain.js";
import { discoverLayout, parseWorkUses, routeDir, routeImport } from "../../../dist/adapters/go/workspace.js";

const FIXTURES = fileURLToPath(new URL("../../fixtures", import.meta.url));
const goSkip = resolveGo().toolchain ? false : "go toolchain unavailable";
const CACHE = mkdtempSync(path.join(tmpdir(), "blastradius-wp42 "));
after(() => rmSync(CACHE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

function temp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function goFiles(root, dir = root, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    if (statSync(abs).isDirectory()) goFiles(root, abs, out);
    else if (name.endsWith(".go")) {
      out.push({ path: path.relative(root, abs).split(path.sep).join("/"), abs, hash: "test" });
    }
  }
  return out;
}

function copyFixture(name) {
  const root = temp(`br42-${name} `);
  cpSync(path.join(FIXTURES, name), root, { recursive: true, filter: (source) => !source.endsWith("README.md") });
  return root;
}

function ctxFor(root, cacheDir = CACHE, env = process.env) {
  const warnings = [];
  return {
    warnings,
    ctx: { root, cacheDir, runnerGateOpen: false, warn: (message) => warnings.push(message) },
    adapter: createGoAdapter(env, { cacheDir }),
  };
}

const edgeKey = (edge) => `${edge.from} ${edge.kind} ${edge.to} ${edge.confidence}`;

test("go.work: `use` list parsing covers the block form and single-line use", () => {
  const text = "go 1.22\n\nuse (\n\t./moda\n\t\"./modb\"\n)\n\nuse ./tools/mod\n";
  assert.deepEqual(parseWorkUses(text), ["./moda", "./modb", "./tools/mod"]);
});

test("layout discovery names the modules of each fixture", () => {
  const workspace = describeGoLayout(path.join(FIXTURES, "robust-go-workspace"));
  assert.equal(workspace.kind, "workspace");
  assert.deepEqual(workspace.modules.map((module) => [module.dir, module.path]), [
    ["moda", "example.com/moda"],
    ["modb", "example.com/modb"],
  ]);
  const empty = describeGoLayout(path.join(FIXTURES, "robust-go-nomodule"));
  assert.equal(empty.kind, "none");
  assert.deepEqual(empty.modules, []);
});

test("go.work: import paths route to the module that owns them", () => {
  const layout = discoverLayout(path.join(FIXTURES, "robust-go-workspace"),
    ["moda/a.go", "moda/go.mod", "modb/b.go", "modb/go.mod", "go.work"]);
  assert.equal(layout.kind, "workspace");
  const route = routeImport(layout, "example.com/moda");
  assert.ok(route);
  assert.equal(route.module.path, "example.com/moda");
  assert.equal(route.rel, "");
  assert.equal(routeImport(layout, "example.com/none"), null);
});

test("go.work workspace: cross-module edges match expected.json", { skip: goSkip }, async () => {
  const root = copyFixture("robust-go-workspace");
  const expected = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const { adapter, ctx, warnings } = ctxFor(root, path.join(root, ".cache"));
  try {
    const files = goFiles(root);
    const change = expected.scenarios[0].change;
    const graph = await adapter.moduleGraph(files, ctx);
    const symbols = await adapter.resolveUses([`${change.file}#${change.symbol}`], files, ctx);
    const nodes = new Map([...graph.nodes, ...symbols.nodes].map((node) => [node.id, node]));
    const edges = [...graph.edges, ...symbols.edges].map(edgeKey).sort();
    assert.deepEqual([...nodes.keys()].sort(), expected.nodes.map((node) => node.id).sort());
    assert.deepEqual(edges, expected.edges.map(edgeKey).sort());
    for (const want of expected.nodes) {
      const node = nodes.get(want.id);
      for (const field of Object.keys(want)) assert.equal(node[field], want[field], `${want.id} ${field}`);
    }
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("go.work workspace: a change in one module reaches the other", { skip: goSkip }, async () => {
  const root = copyFixture("robust-go-workspace");
  const expected = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const { adapter, ctx } = ctxFor(root, path.join(root, ".cache"));
  try {
    const file = path.join(root, ...expected.scenarios[0].change.file.split("/"));
    const source = readFileSync(file, "utf8");
    const edited = source.replace("return 1", "return 2");
    assert.notEqual(edited, source);
    writeFileSync(file, edited);
    const files = goFiles(root);
    const changed = await adapter.changedSymbols([{
      file: expected.scenarios[0].change.file, status: "modified",
      hunks: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 }],
    }], ctx);
    assert.deepEqual(changed.map((symbol) => symbol.id), [`${expected.scenarios[0].change.file}#${expected.scenarios[0].change.symbol}`]);
    const symbols = await adapter.resolveUses(changed.map((symbol) => symbol.id), files, ctx);
    const affected = symbols.edges.filter((edge) => edge.kind === "calls").map((edge) => edge.from);
    const wanted = expected.scenarios[0].affected
      .map((item) => item.id)
      .filter((id) => !id.startsWith("pkg:"));
    assert.deepEqual(affected.sort(), wanted.sort());
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("no go.mod: imports are matched by directory name and explained", { skip: goSkip }, async () => {
  const root = copyFixture("robust-go-nomodule");
  const expected = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const { adapter, ctx, warnings } = ctxFor(root, path.join(root, ".cache"));
  try {
    const files = goFiles(root);
    const graph = await adapter.moduleGraph(files, ctx);
    const edges = graph.edges.map((edge) => `${edge.from} ${edge.kind} ${edge.to} ${edge.confidence}`);
    assert.deepEqual(edges, expected.edges.map((edge) => `${edge.from} ${edge.kind} ${edge.to} ${edge.confidence}`));
    assert.ok(warnings.some((line) => line.includes("no go.mod found")), JSON.stringify(warnings));
    assert.ok(!warnings.some((line) => line.includes("go unavailable")), JSON.stringify(warnings));

    const changed = await adapter.changedSymbols([{
      file: "go/a/a.go", status: "modified",
      hunks: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 }],
    }], ctx);
    assert.deepEqual(changed, []);
    assert.ok(warnings.some((line) => line.includes("no go.mod found") && line.includes("changes")),
      JSON.stringify(warnings));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("nested module with a cold module cache still links offline", { skip: goSkip }, async () => {
  const root = copyFixture("robust-go-workspace");
  // A third module that imports both a workspace package and something that cannot
  // be downloaded: GOPROXY=off and an empty GOMODCACHE, exactly like CI.
  mkdirSync(path.join(root, "modc"));
  writeFileSync(path.join(root, "modc", "go.mod"),
    "module example.com/modc\n\ngo 1.22\n\nrequire example.com/moda v0.0.0\nrequire github.com/example/missing v1.0.0\n");
  writeFileSync(path.join(root, "modc", "c.go"),
    'package c\n\nimport (\n\t"example.com/moda"\n\t"github.com/example/missing/lib"\n)\n\nfunc C() int { return a.A() + lib.X() }\n');
  writeFileSync(path.join(root, "go.work"), "go 1.22\n\nuse (\n\t./moda\n\t./modb\n\t./modc\n)\n");
  const modcache = temp("br42-modcache ");
  const gopath = temp("br42-gopath ");
  const env = { ...process.env, GOMODCACHE: modcache, GOPATH: gopath, GOPROXY: "off", GOFLAGS: "-mod=readonly" };
  const { adapter, ctx } = ctxFor(root, path.join(root, ".cache"), env);
  try {
    const files = goFiles(root);
    const graph = await adapter.moduleGraph(files, ctx);
    const edges = graph.edges.map(edgeKey);
    assert.ok(edges.includes("pkg:modc imports pkg:moda resolved") || edges.includes("pkg:modc imports pkg:moda inferred"),
      JSON.stringify(edges));
    assert.ok(edges.includes("pkg:modb imports pkg:moda resolved"), JSON.stringify(edges));
    const symbols = await adapter.resolveUses(["moda/a.go#A"], files, ctx);
    assert.ok(symbols.edges.some((edge) => edge.from === "modc/c.go#C" && edge.kind === "calls" &&
      edge.confidence === "resolved"), JSON.stringify(symbols.edges));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(modcache, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(gopath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("several nested modules: discovery skips vendor, testdata and hidden folders", () => {
  const root = temp("br42-nested ");
  try {
    mkdirSync(path.join(root, "modA"), { recursive: true });
    mkdirSync(path.join(root, "modB"), { recursive: true });
    mkdirSync(path.join(root, "vendor", "x"), { recursive: true });
    mkdirSync(path.join(root, "testdata", "y"), { recursive: true });
    mkdirSync(path.join(root, ".hidden", "z"), { recursive: true });
    writeFileSync(path.join(root, "modA", "go.mod"), "module example.com/a\n\ngo 1.22\n");
    writeFileSync(path.join(root, "modB", "go.mod"), "module example.com/b\n\ngo 1.22\n");
    writeFileSync(path.join(root, "vendor", "x", "go.mod"), "module example.com/vendor\n");
    writeFileSync(path.join(root, "testdata", "y", "go.mod"), "module example.com/testdata\n");
    writeFileSync(path.join(root, ".hidden", "z", "go.mod"), "module example.com/hidden\n");
    const layout = discoverLayout(root, [
      "modA/go.mod", "modB/go.mod", "vendor/x/go.mod", "testdata/y/go.mod", ".hidden/z/go.mod",
    ], {});
    assert.equal(layout.kind, "modules");
    assert.deepEqual(layout.modules.map((module) => [module.dir, module.path]), [
      ["modA", "example.com/a"],
      ["modB", "example.com/b"],
    ]);
    assert.deepEqual(routeImport(layout, "example.com/a"), { module: layout.modules[0], rel: "" });
    assert.equal(routeImport(layout, "example.com/vendor"), null);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("a local `replace` directive links a module that lives under another import path", () => {
  const root = temp("br42-replace ");
  try {
    mkdirSync(path.join(root, "app"), { recursive: true });
    mkdirSync(path.join(root, "deps", "dep"), { recursive: true });
    writeFileSync(path.join(root, "app", "go.mod"),
      "module example.com/app\n\ngo 1.22\n\nrequire example.com/dep v0.0.0\n\nreplace example.com/dep => ../deps/dep\n");
    writeFileSync(path.join(root, "deps", "dep", "go.mod"), "module example.com/dep\n\ngo 1.22\n");
    const layout = discoverLayout(root, ["app/go.mod", "deps/dep/go.mod"], {});
    assert.equal(layout.kind, "modules");
    const module = layout.modules.find((candidate) => candidate.path === "example.com/app");
    assert.deepEqual(module.localReplaces?.map((replace) => replace.prefix), ["example.com/dep"]);
    // An import of the replacement prefix lands in the replacing project's module, not outside it.
    const route = routeImport(layout, "example.com/dep/sub");
    assert.ok(route);
    assert.equal(route.module.path, "example.com/dep");
    assert.equal(routeDir(route), "deps/dep/sub");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("no go.work at all in GOWORK=off: a workspace root is then just a directory", () => {
  const root = temp("br42-goworkoff ");
  try {
    writeFileSync(path.join(root, "go.work"), "go 1.22\n\nuse ./moda\n");
    mkdirSync(path.join(root, "moda"));
    writeFileSync(path.join(root, "moda", "go.mod"), "module example.com/moda\n\ngo 1.22\n");
    assert.equal(discoverLayout(root, ["moda/go.mod"], {}).kind, "workspace");
    assert.equal(discoverLayout(root, ["moda/go.mod"], { GOWORK: "off" }).kind, "modules");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
