import { execFile, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

/**
 * The only place that spawns processes. Rules:
 * argument arrays only, never a shell, never a .cmd/.bat shim on Windows.
 */

const IS_WINDOWS = process.platform === "win32";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Written to the child's stdin. */
  input?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface RunResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  /** Spawn-level failure (not found, timeout, refused). */
  error?: string;
}

/** Find an executable on PATH without running anything. */
export function which(command: string, envPath: string | undefined = process.env.PATH): string | null {
  const dirs = (envPath ?? "").split(path.delimiter).filter(Boolean);
  const exts = IS_WINDOWS ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""];
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, "");
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      // lstat, not stat/existsSync: Windows app execution aliases (WindowsApps\*.exe) are
      // reparse points that stat() cannot follow, so existsSync() reports them missing.
      try {
        if (!lstatSync(candidate).isDirectory()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

export function isBatchShim(exePath: string): boolean {
  return IS_WINDOWS && /\.(cmd|bat)$/i.test(exePath);
}

/** Run a resolved executable with an argument array. */
export function run(exePath: string, args: readonly string[], opts: RunOptions = {}): RunResult {
  if (isBatchShim(exePath)) {
    return { ok: false, status: null, stdout: "", stderr: "", error: `refusing to run ${path.basename(exePath)}: batch shims need a shell` };
  }
  const r = spawnSync(exePath, [...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    input: opts.input,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 30_000,
    maxBuffer: opts.maxBufferBytes ?? 256 * 1024 * 1024,
    windowsHide: true,
    shell: false,
  });
  if (r.error) {
    return { ok: false, status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error.message };
  }
  return { ok: r.status === 0, status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Read-only commands that can overlap with other independent work. */
export async function runAsync(exePath: string, args: readonly string[],
  opts: Omit<RunOptions, "input"> = {}): Promise<RunResult> {
  if (isBatchShim(exePath)) {
    return { ok: false, status: null, stdout: "", stderr: "", error: `refusing to run ${path.basename(exePath)}: batch shims need a shell` };
  }
  return new Promise(resolve => {
    execFile(exePath, [...args], {
      cwd: opts.cwd, env: opts.env, encoding: "utf8", timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: opts.maxBufferBytes ?? 256 * 1024 * 1024, windowsHide: true, shell: false,
    }, (error, stdout, stderr) => {
      const status = error ? typeof error.code === "number" ? error.code : null : 0;
      resolve({ ok: status === 0, status, stdout, stderr,
        ...(error && status === null ? { error: error.message } : {}) });
    }).stdin?.end();
  });
}


/** `which` + `run`. */
export function runCommand(command: string, args: readonly string[], opts: RunOptions = {}): RunResult {
  const exe = which(command, opts.env?.PATH ?? process.env.PATH);
  if (!exe) return { ok: false, status: null, stdout: "", stderr: "", error: `${command}: not found on PATH` };
  return run(exe, args, opts);
}
