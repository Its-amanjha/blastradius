import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * M0 doctor: reports the detected environment only. No project analysis.
 *
 * Safety: executables are resolved on PATH by this code (no shell), and a
 * candidate inside a WindowsApps folder (the Microsoft Store python alias) is
 * reported and never executed.
 */

const IS_WINDOWS = process.platform === "win32";
const TIMEOUT_MS = 10_000;

/** Environment for every go invocation (PRD §7.4): never touch the network. */
const GO_ENV = { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off", GOFLAGS: "-mod=readonly" };

interface Row {
  name: string;
  status: "ok" | "missing" | "warn";
  detail: string;
}

/** Find an executable on PATH without running anything. */
function which(command: string): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = IS_WINDOWS
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir.replace(/^"|"$/g, ""), command + ext.toLowerCase());
      // lstat, not stat/existsSync: Windows app execution aliases (WindowsApps\*.exe) are
      // reparse points that stat() cannot follow, so existsSync() reports them as missing.
      try {
        if (!lstatSync(candidate).isDirectory()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

function inWindowsApps(exePath: string): boolean {
  return IS_WINDOWS && exePath.toLowerCase().split(path.sep).includes("windowsapps");
}

/**
 * The Store *stub* is a python.exe alias in WindowsApps with no Python package behind it
 * (running it opens the Store). A real Store install puts a
 * PythonSoftwareFoundation.Python.* package folder next to the alias. Decided without
 * executing anything.
 */
function isStoreStub(exePath: string): boolean {
  if (!inWindowsApps(exePath)) return false;
  try {
    return !readdirSync(path.dirname(exePath)).some((e) => /^PythonSoftwareFoundation\.Python\./i.test(e));
  } catch {
    return true;
  }
}

/** Run a resolved .exe with an argument array. Refuses .cmd/.bat (would need a shell). */
function run(exePath: string, args: string[], env: NodeJS.ProcessEnv = process.env, cwd?: string) {
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(exePath)) {
    return { ok: false, out: "", err: `refusing to run ${path.basename(exePath)} (batch shim needs a shell)` };
  }
  const r = spawnSync(exePath, args, { encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true, shell: false, env, cwd });
  if (r.error) return { ok: false, out: "", err: r.error.message };
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

function checkNode(): Row {
  return { name: "node", status: "ok", detail: `${process.version} (${process.execPath})` };
}

function checkGit(): Row {
  const exe = which("git");
  if (!exe) return { name: "git", status: "missing", detail: "not found on PATH" };
  const r = run(exe, ["--version"]);
  if (!r.ok) return { name: "git", status: "warn", detail: `found at ${exe} but 'git --version' failed: ${r.err}` };
  return { name: "git", status: "ok", detail: `${r.out.replace(/^git version\s*/, "")} (${exe})` };
}

const PY_PROBE = "import sys;print('%d.%d.%d' % sys.version_info[:3]);print(sys.executable)";

function checkPython(): Row {
  // PRD §7.3: on Windows try `py -3` first, then `python`; elsewhere python3, then python.
  const candidates: Array<{ cmd: string; prefix: string[] }> = IS_WINDOWS
    ? [{ cmd: "py", prefix: ["-3"] }, { cmd: "python", prefix: [] }]
    : [{ cmd: "python3", prefix: [] }, { cmd: "python", prefix: [] }];

  const notes: string[] = [];
  for (const { cmd, prefix } of candidates) {
    const label = [cmd, ...prefix].join(" ");
    const exe = which(cmd);
    if (!exe) {
      notes.push(`${label}: not on PATH`);
      continue;
    }
    if (isStoreStub(exe)) {
      notes.push(`${label}: Microsoft Store stub at ${exe} (not executed)`);
      continue;
    }
    // -I -S: isolated mode, no site (PRD §7.3). Not project code; probe only.
    const r = run(exe, [...prefix, "-I", "-S", "-c", PY_PROBE]);
    if (!r.ok) {
      notes.push(`${label}: failed (${r.err || "non-zero exit"})`);
      continue;
    }
    const [version = "?", interpreter = exe] = r.out.split(/\r?\n/);
    const store = inWindowsApps(exe) ? ", Microsoft Store install" : "";
    return { name: "python", status: "ok", detail: `${version} via '${label}' (${interpreter}${store})` };
  }
  return { name: "python", status: "missing", detail: `python unavailable — ${notes.join("; ")}` };
}

function checkGo(): Row {
  const exe = which("go");
  if (!exe) return { name: "go", status: "missing", detail: "not found on PATH (Go adapter will run degraded)" };
  const r = run(exe, ["version"], GO_ENV);
  if (!r.ok) return { name: "go", status: "warn", detail: `found at ${exe} but 'go version' failed: ${r.err}` };
  return { name: "go", status: "ok", detail: `${r.out.replace(/^go version\s*/, "")} (${exe})` };
}

function checkRepo(): Row {
  const exe = which("git");
  if (!exe) return { name: "repo", status: "warn", detail: "cannot tell: git not found" };
  const r = run(exe, ["rev-parse", "--is-inside-work-tree"], process.env, process.cwd());
  if (r.ok && r.out === "true") return { name: "repo", status: "ok", detail: `git work tree (${process.cwd()})` };
  return { name: "repo", status: "warn", detail: `not a git repository (${process.cwd()})` };
}

export function runDoctor(): number {
  const rows = [checkNode(), checkGit(), checkPython(), checkGo(), checkRepo()];
  const nameWidth = Math.max(...rows.map((r) => r.name.length));
  const lines = rows.map((r) => `  ${r.status.padEnd(7)} ${r.name.padEnd(nameWidth)}  ${r.detail}`);
  process.stdout.write(["blastradius doctor", "", ...lines, ""].join("\n"));
  return 0;
}
