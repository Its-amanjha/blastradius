import { lstatSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { run, which } from "../../core/proc.js";
import type { Cache } from "../../core/cache.js";

/**
 * Python interpreter resolution:
 *   BLASTRADIUS_PYTHON, then on Windows `py -3` then `python`; elsewhere `python3` then `python`.
 * The Microsoft Store *stub* is never executed. A real Store install is allowed.
 */

export interface PythonToolchain {
  /** Executable to spawn. */
  exe: string;
  /** Arguments that select the interpreter before ours (e.g. ["-3"] for the py launcher). */
  prefix: string[];
  /** How it was found, e.g. "py -3". */
  label: string;
  version: string;
  /** sys.executable as reported by the interpreter. */
  interpreter: string;
  store: boolean;
}

export interface PythonResolution {
  toolchain: PythonToolchain | null;
  /** Why each rejected candidate was rejected. */
  notes: string[];
}

const IS_WINDOWS = process.platform === "win32";
const PROBE = "import sys;print('%d.%d.%d' % sys.version_info[:3]);print(sys.executable)";

function inWindowsApps(exePath: string): boolean {
  return IS_WINDOWS && exePath.toLowerCase().split(path.sep).includes("windowsapps");
}

/**
 * The Store stub is a python.exe alias in WindowsApps with no Python package behind it
 * (running it opens the Store). A real Store install puts a PythonSoftwareFoundation.Python.*
 * package folder next to the alias. Decided without executing anything.
 */
export function isStoreStub(exePath: string): boolean {
  if (!inWindowsApps(exePath)) return false;
  try {
    return !readdirSync(path.dirname(exePath)).some((e) => /^PythonSoftwareFoundation\.Python\./i.test(e));
  } catch {
    return true;
  }
}

function executableStamp(exe: string): string | undefined {
  if (!path.isAbsolute(exe)) return;
  try {
    const s = inWindowsApps(exe) ? lstatSync(exe) : statSync(exe);
    return JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  } catch {
    return undefined;
  }
}

export function resolvePython(env: NodeJS.ProcessEnv = process.env, cache?: Cache): PythonResolution {
  const candidates: Array<{ exe: string | null; prefix: string[]; label: string }> = [];
  if (env.BLASTRADIUS_PYTHON) {
    // An explicit override is authoritative: if it does not work, python is reported as
    // unavailable (and the adapter degrades honestly) instead of silently using another
    // interpreter than the one the user asked for.
    candidates.push({ exe: env.BLASTRADIUS_PYTHON, prefix: [], label: "BLASTRADIUS_PYTHON" });
  } else {
    const names = IS_WINDOWS ? [["py", ["-3"]], ["python", []]] : [["python3", []], ["python", []]];
    for (const [cmd, prefix] of names as Array<[string, string[]]>) {
      candidates.push({ exe: which(cmd, env.PATH), prefix, label: [cmd, ...prefix].join(" ") });
    }
  }

  const notes: string[] = [];
  for (const c of candidates) {
    if (!c.exe) {
      notes.push(`${c.label}: not on PATH`);
      continue;
    }
    if (isStoreStub(c.exe)) {
      notes.push(`${c.label}: Microsoft Store stub at ${c.exe} (not executed)`);
      continue;
    }
    const stamp = cache && executableStamp(c.exe);
    const key = JSON.stringify([c.exe, c.prefix, env.PATH, env.PY_PYTHON, env.PY_PYTHON3, env.VIRTUAL_ENV]);
    const cached = (stamp && cache?.get("python-toolchain@1", key, stamp)) as
      { version: string; interpreter: string; stamp: string } | undefined;
    if (cached && typeof cached.version === "string" && typeof cached.interpreter === "string" &&
      cached.stamp && executableStamp(cached.interpreter) === cached.stamp) {
      return { toolchain: { exe: c.exe, prefix: c.prefix, label: c.label, version: cached.version,
        interpreter: cached.interpreter, store: inWindowsApps(c.exe) }, notes };
    }
    // -I -S: isolated mode, no site. Probe only; no project code.
    const r = run(c.exe, [...c.prefix, "-I", "-S", "-c", PROBE], { timeoutMs: 10_000 });
    if (!r.ok) {
      notes.push(`${c.label}: failed (${(r.error ?? r.stderr.trim()) || "non-zero exit"})`);
      continue;
    }
    const [version = "?", interpreter = c.exe] = r.stdout.trim().split(/\r?\n/);
    const interpreterStamp = stamp && executableStamp(interpreter);
    if (stamp && interpreterStamp) {
      cache?.set("python-toolchain@1", key, stamp, { version, interpreter, stamp: interpreterStamp });
    }
    return {
      toolchain: { exe: c.exe, prefix: c.prefix, label: c.label, version, interpreter, store: inWindowsApps(c.exe) },
      notes,
    };
  }
  return { toolchain: null, notes };
}
