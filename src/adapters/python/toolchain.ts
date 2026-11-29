import { readdirSync } from "node:fs";
import path from "node:path";
import { run, which } from "../../core/proc.js";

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

export function resolvePython(env: NodeJS.ProcessEnv = process.env): PythonResolution {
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
    // -I -S: isolated mode, no site. Probe only; no project code.
    const r = run(c.exe, [...c.prefix, "-I", "-S", "-c", PROBE], { timeoutMs: 10_000 });
    if (!r.ok) {
      notes.push(`${c.label}: failed (${(r.error ?? r.stderr.trim()) || "non-zero exit"})`);
      continue;
    }
    const [version = "?", interpreter = c.exe] = r.stdout.trim().split(/\r?\n/);
    return {
      toolchain: { exe: c.exe, prefix: c.prefix, label: c.label, version, interpreter, store: inWindowsApps(c.exe) },
      notes,
    };
  }
  return { toolchain: null, notes };
}
