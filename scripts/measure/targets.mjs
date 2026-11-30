// Target configuration. All paths are derived from --root or BLASTRADIUS_M9_ROOT.
import path from "node:path";

const DEAD_PROXY = "http://127.0.0.1:9";

export const TARGETS = [
  {
    name: "date-fns",
    language: "typescript",
    commit: "a9739fb3e5384a810e90d7376446f6d84ecc5029",
    cloneDir: "date-fns",
    sourceGlobs: ["pkgs/core/src/**/*.ts"],
    excludeGlobs: [
      "**/test.ts",
      "**/*.test.ts",
      "**/*.tp.ts",
      "**/*.spec.ts",
      "**/*.d.ts",
      "**/index.ts",
      "**/_lib/test/**",
    ],
    dependencyDirs: [
      "node_modules",
      "pkgs/core/node_modules",
      "pkgs/dev/node_modules",
      "pkgs/docs/node_modules",
      "pkgs/tz/node_modules",
      "pkgs/utc/node_modules",
    ],
    runner: {
      kind: "vitest",
      cwd: "pkgs/core",
      bin: "node_modules/vitest/vitest.mjs",
      args: ["run", "--project", "main", "--reporter=json", "--outputFile={out}"],
    },
    env: {
      HTTP_PROXY: DEAD_PROXY,
      HTTPS_PROXY: DEAD_PROXY,
      ALL_PROXY: DEAD_PROXY,
      NO_PROXY: "",
    },
  },
  {
    name: "werkzeug",
    language: "python",
    commit: "0f43c6ebd426039e4b99ec22535c2c8a2ec2f69f",
    cloneDir: "werkzeug",
    sourceGlobs: ["src/**/*.py"],
    excludeGlobs: ["**/__init__.py"],
    dependencyDirs: [".venv"],
    pythonPath: ["src"],
    runner: {
      kind: "pytest",
      cwd: ".",
      python: ".venv/Scripts/python.exe",
      args: ["-m", "pytest", "-p", "no:cacheprovider", "--junitxml={out}", "-q"],
    },
    env: {
      HTTP_PROXY: DEAD_PROXY,
      HTTPS_PROXY: DEAD_PROXY,
      ALL_PROXY: DEAD_PROXY,
      NO_PROXY: "",
    },
  },
  {
    name: "aiohttp",
    language: "python",
    commit: "f6bd242e7d3cf8ab3097fb5be1c5b44464bb80c3",
    cloneDir: "aiohttp",
    // Python return-constant and statement-removal sites frequently produce invalid code;
    // these four operators give a high yield of runnable mutants for the stress batch.
    operators: ["relational-flip", "arithmetic-swap", "boolean-literal-flip", "condition-negation"],
    sourceGlobs: ["aiohttp/**/*.py"],
    excludeGlobs: ["**/__init__.py"],
    dependencyDirs: [".venv"],
    runner: {
      kind: "pytest",
      cwd: ".",
      python: ".venv/Scripts/python.exe",
      args: [
        "-m",
        "pytest",
        "-p",
        "no:cacheprovider",
        "--junitxml={out}",
        "-q",
        "--no-cov",
        "--numprocesses=0",
        "-m",
        "not dev_mode and not autobahn and not internal",
      ],
    },
    env: {
      AIOHTTP_NO_EXTENSIONS: "1",
      MULTIDICT_NO_EXTENSIONS: "1",
      HTTP_PROXY: DEAD_PROXY,
      HTTPS_PROXY: DEAD_PROXY,
      ALL_PROXY: DEAD_PROXY,
      NO_PROXY: "127.0.0.1,localhost,::1",
    },
  },
  {
    name: "echo",
    language: "go",
    commit: "59aacddc4a13904b8a80a76f1ec838c495b5feca",
    cloneDir: "echo",
    module: "github.com/labstack/echo/v5",
    sourceGlobs: ["**/*.go"],
    excludeGlobs: ["**/*_test.go"],
    dependencyDirs: [],
    runner: {
      kind: "go",
      cwd: ".",
      args: ["test", "-json", "-count=1", "./..."],
    },
    // No HTTP proxy variables: they break echo's loopback server tests.
    env: {
      GOTOOLCHAIN: "local",
      GOPROXY: "off",
      GOFLAGS: "-mod=readonly",
    },
  },
];

export function rootFromArgs(argv, env = process.env) {
  const flag = argv.indexOf("--root");
  if (flag >= 0 && argv[flag + 1]) return path.resolve(argv[flag + 1]);
  if (env.BLASTRADIUS_M9_ROOT) return path.resolve(env.BLASTRADIUS_M9_ROOT);
  throw new Error("missing root: pass --root <dir> or set BLASTRADIUS_M9_ROOT");
}

export function resolveTargets(root, names) {
  const wanted = names && names.length ? names : TARGETS.map((t) => t.name);
  return wanted.map((name) => {
    const target = TARGETS.find((t) => t.name === name);
    if (!target) throw new Error(`unknown target: ${name}`);
    return { ...target, clonePath: path.join(root, target.cloneDir) };
  });
}
