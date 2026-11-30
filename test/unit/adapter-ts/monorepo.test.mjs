import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { typescriptAdapter as adapter } from "../../../dist/adapters/typescript/index.js";
import { discover } from "../../../dist/core/discover.js";

for (const scheme of ["pnpm with project references", "npm with nearest configs", "custom referenced config"]) {
  test(`monorepo uses per-project aliases and resolves workspace exports (${scheme})`, async t => {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "br monorepo symbols ")));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    cpSync("test/fixtures/ts-monorepo", root, { recursive: true });
    if (scheme.startsWith("npm")) {
      rmSync(path.join(root, "pnpm-workspace.yaml"));
      writeFileSync(path.join(root, "package.json"), '{"private":true,"workspaces":{"packages":["packages/*"]}}');
      writeFileSync(path.join(root, "tsconfig.json"), '{}');
    }
    if (scheme.startsWith("custom")) {
      const app = path.join(root, "packages/app");
      const build = path.join(app, "build-config.json");
      renameSync(path.join(app, "tsconfig.json"), build);
      const shared = path.join(root, "packages/config");
      mkdirSync(shared);
      writeFileSync(path.join(shared, "package.json"),
        JSON.stringify({ name: "@example/config", exports: { "./base": "./base.json" } }));
      writeFileSync(path.join(shared, "base.json"),
        JSON.stringify({ compilerOptions: { baseUrl: "${configDir}/src", paths: { "@/*": ["*"] } } }));
      const settings = JSON.parse(readFileSync(build, "utf8"));
      delete settings.compilerOptions.baseUrl;
      delete settings.compilerOptions.paths;
      settings.extends = "@example/config/base";
      writeFileSync(build, JSON.stringify(settings));
      const config = path.join(root, "tsconfig.json");
      writeFileSync(config, readFileSync(config, "utf8").replace("./packages/app", "./packages/app/build-config.json"));
    }
    const expected = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
    const warnings = [];
    const ctx = { root, cacheDir: path.join(root, ".blastradius"), runnerGateOpen: false,
      warn: message => warnings.push(message) };
    const files = discover(root, [adapter]).byAdapter.get(adapter.id);
    const modules = await adapter.moduleGraph(files, ctx);
    const refs = await adapter.resolveUses(expected.nodes.map(node => node.id), files, ctx);
    const key = edge => JSON.stringify([edge.from, edge.to, edge.kind, edge.confidence, edge.file, edge.line]);
    assert.deepEqual(refs.edges.map(key).sort(), expected.edges.map(key).sort());
    assert.deepEqual(refs.nodes.filter(node => node.entry).map(node => ({ id: node.id, ...node.entry })), expected.entries);
    assert.deepEqual(modules.unverified, expected.unverified);
    assert.deepEqual(warnings, []);
    assert.ok(modules.edges.some(edge =>
      edge.from === "packages/app/src/orders.ts" && edge.to === "packages/core/src/index.ts"));
  });
}
