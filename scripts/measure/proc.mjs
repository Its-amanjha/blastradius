// Process execution for the measurement scripts. Argument arrays only; never a shell.
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

const IS_WINDOWS = process.platform === "win32";

export function resolveOnPath(command, envPath = process.env.PATH) {
  const dirs = (envPath || "").split(path.delimiter).filter(Boolean);
  const exts = IS_WINDOWS
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [];
  const names = IS_WINDOWS ? [command, ...exts.map((e) => command + e.toLowerCase())] : [command];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir.replace(/^"|"$/g, ""), name);
      try {
        if (!lstatSync(candidate).isDirectory()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

/**
 * Run an executable with an argument array.
 * Refuses .cmd/.bat shims: those need a shell, which is forbidden here.
 */
export function exec(exe, args, opts = {}) {
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(exe)) {
    return { ok: false, status: null, stdout: "", stderr: "", error: `refusing batch shim ${exe}`, durationMs: 0 };
  }
  const started = Date.now();
  const r = spawnSync(exe, [...args], {
    cwd: opts.cwd,
    env: opts.env || process.env,
    encoding: "utf8",
    input: opts.input,
    maxBuffer: opts.maxBufferBytes || 512 * 1024 * 1024,
    timeout: opts.timeoutMs || 30_000,
    windowsHide: true,
    shell: false,
  });
  const durationMs = Date.now() - started;
  if (r.error) {
    return {
      ok: false,
      status: r.status ?? null,
      stdout: r.stdout || "",
      stderr: r.stderr || "",
      error: r.error.message,
      durationMs,
    };
  }
  return {
    ok: r.status === 0,
    status: r.status ?? null,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    durationMs,
  };
}

export function resolveGo(env) {
  if (env.GO_BIN) return env.GO_BIN;
  const found = resolveOnPath("go");
  if (found) return found;
  const programFiles = env["ProgramFiles"] || "C:\\Program Files";
  const candidate = path.join(programFiles, "Go", "bin", "go.exe");
  try {
    if (lstatSync(candidate).isFile()) return candidate;
  } catch {
    // absent
  }
  throw new Error("go executable not found; set GO_BIN");
}
