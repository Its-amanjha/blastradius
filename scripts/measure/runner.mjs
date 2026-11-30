// Scratch preparation and one full test-suite invocation per target.
import fs from "node:fs";
import path from "node:path";
import { exec, resolveGo } from "./proc.mjs";
import { toPosix } from "./glob.mjs";
import { parseResult } from "./parse-results.mjs";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

function git(args, cwd, timeoutMs = 60_000) {
  return exec("git", args, { cwd, timeoutMs });
}

export function verifyCommit(clonePath, commit) {
  const r = git(["rev-parse", "HEAD"], clonePath);
  const head = (r.stdout || "").trim();
  if (!r.ok || head !== commit) {
    throw new Error(`commit mismatch for ${clonePath}: expected ${commit}, got ${head || r.error || "unknown"}`);
  }
  return head;
}

export function prepareScratch(target, scratchRoot) {
  const scratch = path.join(scratchRoot, target.name);
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(scratch), { recursive: true });
  const exclusions = target.dependencyDirs.map((d) => d.replace(/\\/g, "/"));
  fs.cpSync(target.clonePath, scratch, {
    recursive: true,
    filter: (src) => {
      const rel = toPosix(path.relative(target.clonePath, src));
      if (!rel) return true;
      const parts = rel.split("/");
      if (parts.some((part) => part === "node_modules" || part === ".venv")) return false;
      return !exclusions.some((p) => rel === p || rel.startsWith(`${p}/`));
    },
  });
  for (const dep of target.dependencyDirs) {
    const from = path.join(target.clonePath, dep);
    const to = path.join(scratch, dep);
    if (!fs.existsSync(from)) throw new Error(`missing dependency directory: ${from}`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.symlinkSync(from, to, "junction");
  }
  const scratchExtras = [];
  if (target.runner.kind === "vitest") {
    const wrapper = path.join(scratch, "pkgs", "core", "measure.vitest.config.ts");
    fs.writeFileSync(
      wrapper,
      'import base from "./vitest.config.ts";\n' +
        'export default { ...base, cacheDir: process.env.BLASTRADIUS_CACHE_DIR };\n',
      "utf8",
    );
    scratchExtras.push("pkgs/core/measure.vitest.config.ts");
  }
  const excludeFile = path.join(scratch, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.appendFileSync(
    excludeFile,
    `\n# measurement scratch dependencies\n${[...exclusions, ...scratchExtras].join("\n")}\n`,
  );
  verifyCommit(scratch, target.commit);
  return scratch;
}

function childEnv(target, scratch, extra = {}) {
  const env = { ...process.env };
  if (target.language === "go") {
    for (const key of PROXY_KEYS) delete env[key];
  }
  for (const [key, value] of Object.entries(target.env)) {
    env[key] = value;
    if (/^(HTTP|HTTPS|ALL|NO)_PROXY$/i.test(key)) env[key.toLowerCase()] = value;
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  const pythonPath = target.pythonPath || [];
  if (pythonPath.length) {
    const existing = env.PYTHONPATH ? env.PYTHONPATH.split(path.delimiter) : [];
    env.PYTHONPATH = [...pythonPath.map((p) => path.join(scratch, p)), ...existing].join(path.delimiter);
  }
  return env;
}

/** Run the full suite once. Returns parsed results and the raw process result. */
/**
 * Some suites (werkzeug's live-server tests) leave reloader processes running after the test
 * command exits. They poll forever, so across 30+ mutants they pile up and eat the CPU. After
 * each run, stop any process whose executable or command line points inside this scratch copy,
 * and only those: the scratch path is unique to the harness.
 */
export function stopStrays(scratch) {
  const dir = path.resolve(scratch);
  if (process.platform === "win32") {
    const escaped = dir.replace(/'/g, "''");
    const script = [
      `$dir = '${escaped}'`,
      "Get-CimInstance Win32_Process | Where-Object {",
      "  $_.ProcessId -ne $PID -and (($_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, 'OrdinalIgnoreCase')) -or",
      "  ($_.CommandLine -and $_.CommandLine.IndexOf($dir, [StringComparison]::OrdinalIgnoreCase) -ge 0))",
      "} | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }",
    ].join("\n");
    exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 60_000 });
  } else {
    exec("pkill", ["-f", dir], { timeoutMs: 30_000 });
  }
}

export function runSuite(target, scratch, outFile, timeoutMs = 900_000) {
  const kind = target.runner.kind;
  const cwd = path.join(scratch, target.runner.cwd);
  const env = childEnv(target, scratch);
  let exe;
  let args;
  if (kind === "vitest") {
    exe = process.execPath;
    env.BLASTRADIUS_CACHE_DIR = path.join(path.dirname(outFile), "vite-cache");
    args = [
      path.join(scratch, target.runner.bin),
      "run",
      "--config",
      "measure.vitest.config.ts",
      ...target.runner.args.slice(1).map((a) => a.replace("{out}", outFile)),
    ];
  } else if (kind === "pytest") {
    exe = path.join(scratch, target.runner.python);
    args = target.runner.args.map((a) => a.replace("{out}", outFile));
  } else if (kind === "go") {
    exe = resolveGo(env);
    args = [...target.runner.args];
  } else {
    throw new Error(`unsupported runner: ${kind}`);
  }
  const raw = exec(exe, args, { cwd, env, timeoutMs });
  stopStrays(scratch);
  const text = kind === "go" ? raw.stdout : fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
  let parsed;
  try {
    parsed = parseResult(kind, text, scratch);
  } catch (error) {
    return { raw, parsed: { totalTests: 0, failingTests: [], buildFailures: [String(error.message || error)] } };
  }
  return { raw, parsed };
}

export function scratchStatus(scratch) {
  const r = git(["status", "--porcelain"], scratch);
  return (r.stdout || "").split(/\r?\n/).filter(Boolean);
}

export function originalStatuses(targets) {
  return targets.map((target) => {
    const r = git(["status", "--porcelain"], target.clonePath);
    return { name: target.name, clone: target.clonePath, status: (r.stdout || "").trim() };
  });
}
