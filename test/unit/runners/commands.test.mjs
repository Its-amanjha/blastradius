import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { argvFor, displayFor, displayHead } from "../../../dist/runners/plan.js";
import { parseVitestProjects, vitestProjectFor, stripComments } from "../../../dist/runners/projects.js";
import { Detector } from "../../../dist/runners/detect.js";

const RUNNERS = ["vitest", "jest", "playwright", "cypress", "node-test", "pytest", "unittest", "go-test"];

function temp() {
  return mkdtempSync(path.join(tmpdir(), "br runners "));
}

/** Split a display string into tokens, undoing the display quoting. */
function tokens(display) {
  return [...display.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

test("display and spawned argv agree for every runner (same flags, same files)", () => {
  const files = ["src/a b.test.ts", "src/c.test.ts"];
  const extra = ["--project=main"];
  for (const runner of RUNNERS) {
    for (const pm of ["npm", "pnpm", "yarn"]) {
      const display = displayFor(runner, pm, files, extra);
      const head = displayHead(runner, pm);
      const shown = tokens(display).slice(head.length);
      assert.deepEqual(shown, argvFor(runner, files, extra), `${runner}/${pm}: ${display}`);
    }
  }
});

test("a sub-folder runner is displayed as cd <folder> && <command>", () => {
  assert.equal(displayFor("vitest", "npm", ["src/x/test.ts"], ["--project=main"], "pkgs/core"),
    "cd pkgs/core && npx vitest run --project=main src/x/test.ts");
  assert.equal(displayFor("go-test", null, ["./internal/cart"], [], "."), "go test ./internal/cart");
  assert.equal(displayFor("vitest", "npm", ["a.test.ts"], [], "odd dir"), 'cd "odd dir" && npx vitest run a.test.ts');
});

test("vitest projects: commented-out settings are ignored, includes decide, browser projects never chosen", () => {
  const config = `
    export default defineConfig({ test: { projects: [
      { test: { name: "main", dir: "src", include: ["**/test.ts"] } },
      { test: { name: "browser", include: ["src/**/test.ts"], browser: { enabled: true } } },
      { test: { name: "temporarily", dir: "src", include: ["**/test.tp.ts"],
          browser: { /* enabled: true, */ provider: x() } } }, // enabled: true
    ] } });`;
  const projects = parseVitestProjects(config);
  assert.deepEqual(projects.map((p) => [p.name, p.browser]), [["main", false], ["browser", true], ["temporarily", false]]);
  assert.equal(stripComments('a // "x"\n"// kept"'), 'a \n"// kept"');

  const dir = temp();
  try {
    writeFileSync(path.join(dir, "vitest.config.ts"), config);
    assert.deepEqual(vitestProjectFor(dir, "src/addDays/test.ts"), { extra: ["--project=main"] });
    assert.deepEqual(vitestProjectFor(dir, "src/addDays/test.tp.ts"), { extra: ["--project=temporarily"] });
    const unclear = vitestProjectFor(dir, "other/thing.spec.ts");
    assert.deepEqual(unclear.extra, []);
    assert.match(unclear.note, /vitest projects: main, browser, temporarily/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("no projects in the config means no flag and no note", () => {
  const dir = temp();
  try {
    writeFileSync(path.join(dir, "vitest.config.ts"), "export default { test: { include: ['**/*.test.ts'] } }");
    assert.deepEqual(vitestProjectFor(dir, "a.test.ts"), { extra: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("a lockfile's package manager is shown only if it is on PATH; otherwise npx with a note", async () => {
  const root = temp();
  const savedPath = process.env.PATH;
  try {
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { vitest: "1.0.0" } }));
    writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "a.test.ts"), "");
    const file = path.join(root, "src", "a.test.ts");

    process.env.PATH = path.join(root, "no-such-bin");
    const missing = await new Detector(root, false, () => {}).place(file);
    assert.equal(missing.pm, "npm");
    assert.deepEqual(missing.notes, ["pnpm not found; using npx"]);
    assert.equal(displayFor(missing.runner, missing.pm, [missing.arg], missing.extra), "npx vitest run src/a.test.ts");

    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const fake = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const fakePath = path.join(bin, fake);
    writeFileSync(fakePath, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    if (process.platform !== "win32") chmodSync(fakePath, 0o755);
    process.env.PATH = bin;
    const present = await new Detector(root, false, () => {}).place(file);
    assert.equal(present.pm, "pnpm");
    assert.deepEqual(present.notes, []);
    assert.equal(displayFor(present.runner, present.pm, [present.arg], present.extra), "pnpm exec vitest run src/a.test.ts");
  } finally {
    process.env.PATH = savedPath;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
