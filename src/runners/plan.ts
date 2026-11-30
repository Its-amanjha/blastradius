import { existsSync } from "node:fs";
import path from "node:path";
import { quoteArg, readJson, type PackageJson } from "./paths.js";
import type { PackageManager, Placement, RunnerId } from "./types.js";

const JS_RUNNER_PACKAGES: Partial<Record<RunnerId, string>> = {
  vitest: "vitest",
  jest: "jest",
  playwright: "@playwright/test",
  cypress: "cypress",
};

/**
 * argv after the executable (JS: after the resolved bin script). Never a shell string.
 * `extra` holds per-test flags such as `--project=main`; the display uses the same list.
 */
export function argvFor(runner: RunnerId, files: readonly string[], extra: readonly string[] = []): string[] {
  switch (runner) {
    case "vitest":
      return ["run", ...extra, ...files];
    case "jest":
      return [...extra, "--runTestsByPath", ...files];
    case "playwright":
      return ["test", ...extra, ...files];
    case "cypress":
      return ["run", ...extra, "--spec", files.join(",")];
    case "node-test":
      return ["--test", ...files];
    case "pytest":
      return ["-m", "pytest", ...files];
    case "unittest":
      return ["-m", "unittest", ...files];
    case "go-test":
      return ["test", ...files];
  }
}

/** The command name a human types for each runner (what argv[0] stands for). */
export function displayHead(runner: RunnerId, pm: PackageManager | null): string[] {
  const js = (bin: string): string[] => (pm === "pnpm" ? ["pnpm", "exec", bin] : pm === "yarn" ? ["yarn", bin] : ["npx", bin]);
  switch (runner) {
    case "vitest":
      return js("vitest");
    case "jest":
      return js("jest");
    case "playwright":
      return js("playwright");
    case "cypress":
      return js("cypress");
    case "node-test":
      return ["node"];
    case "pytest":
    case "unittest":
      return ["python"];
    case "go-test":
      return ["go"];
  }
}

/**
 * Copy-paste display command. Quoted only for the human; argv never goes through a shell.
 * When the runner works from a sub-folder, the display starts with `cd <folder> &&` so it runs
 * as printed from the analysed root (bash, zsh and PowerShell 7 all accept `&&`).
 */
export function displayFor(
  runner: RunnerId,
  pm: PackageManager | null,
  files: readonly string[],
  extra: readonly string[] = [],
  cwdRel = "",
): string {
  const argv = argvFor(runner, files, extra);
  // Cypress takes one comma-joined --spec argument; it is always quoted in the display form.
  const shown = argv.map((a, i) => (runner === "cypress" && argv[i - 1] === "--spec" ? `"${a}"` : quoteArg(a)));
  const command = [...displayHead(runner, pm), ...shown].join(" ");
  return cwdRel && cwdRel !== "." ? `cd ${quoteArg(cwdRel)} && ${command}` : command;
}

/** Node argv path for a JS runner's bin script, resolved from its package.json, never a .cmd. */
export function resolveRunnerBin(cwd: string, runner: RunnerId, root: string): string | null {
  const pkgName = JS_RUNNER_PACKAGES[runner];
  if (!pkgName) return null;
  const stop = path.resolve(root);
  let dir = path.resolve(cwd);
  if (dir !== stop && !dir.startsWith(stop + path.sep)) dir = stop;
  for (;;) {
    const pkgDir = path.join(dir, "node_modules", ...pkgName.split("/"));
    const pkg = readJson<PackageJson>(path.join(pkgDir, "package.json"));
    if (pkg) {
      const short = pkgName.split("/").pop() ?? pkgName;
      let bin: string | undefined;
      if (typeof pkg.bin === "string") bin = pkg.bin;
      else if (pkg.bin) bin = pkg.bin[short] ?? Object.values(pkg.bin)[0];
      if (bin) {
        const abs = path.resolve(pkgDir, bin);
        if (existsSync(abs)) return abs;
      }
    }
    if (dir === stop) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** unittest addresses files as dotted modules. */
export function unittestModule(file: string): string {
  const parts = file.replace(/\.py$/i, "").split("/").filter(Boolean);
  if (parts[parts.length - 1] === "__init__") parts.pop();
  return parts.join(".");
}

/** Tests are run together only when runner, folder and extra flags all agree. */
export function groupKey(placement: Placement): string {
  return `${placement.runner}\u0000${placement.cwd}\u0000${(placement.extra ?? []).join("\u0001")}`;
}
