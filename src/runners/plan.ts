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

/** argv after the executable (JS: after the resolved bin script). Never a shell string. */
export function argvFor(runner: RunnerId, files: readonly string[]): string[] {
  switch (runner) {
    case "vitest":
      return ["run", ...files];
    case "jest":
      return ["--runTestsByPath", ...files];
    case "playwright":
      return ["test", ...files];
    case "cypress":
      return ["run", "--spec", files.join(",")];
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

function jsPrefix(pm: PackageManager | null): string[] {
  if (pm === "pnpm") return ["pnpm", "exec"];
  if (pm === "yarn") return ["yarn"];
  return ["npx"];
}

/** Copy-paste display command. Quoted only for the human; argv never goes through a shell. */
export function displayFor(runner: RunnerId, pm: PackageManager | null, files: readonly string[]): string {
  // Cypress takes one comma-joined --spec argument; it is always quoted in the display form.
  if (runner === "cypress") {
    return [...jsPrefix(pm), "cypress", "run", "--spec", `"${files.join(",")}"`].join(" ");
  }
  let tokens: string[];
  switch (runner) {
    case "vitest":
      tokens = [...jsPrefix(pm), "vitest", ...argvFor(runner, files)];
      break;
    case "jest":
      tokens = [...jsPrefix(pm), "jest", ...argvFor(runner, files)];
      break;
    case "playwright":
      tokens = [...jsPrefix(pm), "playwright", ...argvFor(runner, files)];
      break;
    case "node-test":
      tokens = ["node", ...argvFor(runner, files)];
      break;
    case "pytest":
      tokens = ["python", ...argvFor(runner, files)];
      break;
    case "unittest":
      tokens = ["python", ...argvFor(runner, files)];
      break;
    case "go-test":
      tokens = ["go", ...argvFor(runner, files)];
      break;
  }
  return tokens.map(quoteArg).join(" ");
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

export function groupKey(placement: Placement): string {
  return `${placement.runner}\u0000${placement.cwd}`;
}
