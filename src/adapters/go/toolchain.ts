import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { run, which } from "../../core/proc.js";
import type { Cache } from "../../core/cache.js";

/**
 * Go toolchain resolution. Every go invocation uses GO_ENV: never fetch modules,
 * never rewrite go.mod, never download a toolchain.
 */

export const GO_ENV_OVERRIDES = { GOTOOLCHAIN: "local", GOPROXY: "off", GOFLAGS: "-mod=readonly" } as const;

export function goEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, ...GO_ENV_OVERRIDES };
}

export interface GoToolchain {
  exe: string;
  version: string;
  /** False when found in a standard install location but not on PATH. */
  onPath: boolean;
}

export interface GoResolution {
  toolchain: GoToolchain | null;
  notes: string[];
}

const EXE = process.platform === "win32" ? "go.exe" : "go";

/** Standard install locations, checked only when `go` is not on PATH. */
function standardLocations(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  if (env.GOROOT) out.push(path.join(env.GOROOT, "bin", EXE));
  if (process.platform === "win32") {
    out.push(path.join(env.ProgramFiles ?? "C:\\Program Files", "Go", "bin", EXE));
  } else {
    out.push("/usr/local/go/bin/go", "/opt/homebrew/bin/go", "/usr/lib/go/bin/go");
  }
  return out;
}

function exists(p: string): boolean {
  try {
    return !lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function resolveGo(env: NodeJS.ProcessEnv = process.env, cache?: Cache): GoResolution {
  const notes: string[] = [];
  const candidates: Array<{ exe: string; onPath: boolean; label: string }> = [];
  // BLASTRADIUS_GO is authoritative (like BLASTRADIUS_PYTHON): when set, it is the only
  // candidate. A missing path means "Go unavailable", with no fallback to PATH or standard
  // install folders. That's how users and CI force degraded mode on every OS.
  if (env.BLASTRADIUS_GO) candidates.push({ exe: env.BLASTRADIUS_GO, onPath: false, label: "BLASTRADIUS_GO" });
  const onPath = env.BLASTRADIUS_GO ? null : which("go", env.PATH);
  if (env.BLASTRADIUS_GO) {
    // no further candidates
  } else if (onPath) candidates.push({ exe: onPath, onPath: true, label: "PATH" });
  else {
    notes.push("go: not on PATH");
    for (const loc of standardLocations(env)) if (exists(loc)) candidates.push({ exe: loc, onPath: false, label: loc });
  }

  for (const c of candidates) {
    let stamp: string | undefined;
    if (cache && path.isAbsolute(c.exe)) {
      try {
        const s = statSync(c.exe);
        stamp = JSON.stringify([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
      } catch { /* the probe reports inaccessible candidates */ }
    }
    const cachedVersion = stamp && cache?.get("go-toolchain@1", c.exe, stamp);
    if (typeof cachedVersion === "string" && cachedVersion) {
      return { toolchain: { exe: c.exe, version: cachedVersion, onPath: c.onPath }, notes };
    }
    const r = run(c.exe, ["version"], { env: goEnv(env), timeoutMs: 15_000 });
    if (!r.ok) {
      notes.push(`${c.label}: 'go version' failed (${(r.error ?? r.stderr.trim()) || "non-zero exit"})`);
      continue;
    }
    const version = r.stdout.trim().replace(/^go version\s*/, "");
    if (stamp && version) cache?.set("go-toolchain@1", c.exe, stamp, version);
    return { toolchain: { exe: c.exe, version, onPath: c.onPath }, notes };
  }
  return { toolchain: null, notes };
}
