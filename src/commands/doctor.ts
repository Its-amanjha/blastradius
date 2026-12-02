import { existsSync } from "node:fs";
import path from "node:path";
import type { AdapterContext } from "../core/adapter.js";
import { discover, listProjectFiles } from "../core/discover.js";
import { repoRoot } from "../core/git.js";
import { runCommand } from "../core/proc.js";
import { adapters } from "../registry.js";
import { describeGoLayout } from "../adapters/go/index.js";

/**
 * `br doctor [path]`: the detected environment plus per-language file counts.
 * No analysis. Language-specific detection lives in each adapter's capabilities().
 */

interface Row {
  status: "ok" | "warn" | "missing";
  name: string;
  detail: string;
}

function gitRow(): Row {
  const r = runCommand("git", ["--version"]);
  if (r.error) return { status: "missing", name: "git", detail: "not found on PATH (needed for `br changed`)" };
  if (!r.ok) return { status: "warn", name: "git", detail: `'git --version' failed: ${r.stderr.trim()}` };
  return { status: "ok", name: "git", detail: r.stdout.trim().replace(/^git version\s*/, "") };
}

export async function runDoctor(target?: string): Promise<number> {
  const root = path.resolve(target ?? process.cwd());
  const ctx: AdapterContext = {
    root,
    cacheDir: path.join(root, ".blastradius"),
    runnerGateOpen: false,
    warn: () => {},
  };

  const rows: Row[] = [{ status: "ok", name: "node", detail: process.version }, gitRow()];
  for (const a of adapters) {
    const c = await a.capabilities(ctx);
    if (!c.available) rows.push({ status: "missing", name: a.id, detail: c.degradedReason ?? "unavailable" });
    else rows.push({ status: c.degradedReason ? "warn" : "ok", name: a.id, detail: [c.toolchain, c.degradedReason].filter(Boolean).join(". ") });
  }

  const d = discover(root, adapters);
  const repo = repoRoot(root);
  const counts = adapters.map((a) => [a.id, d.byAdapter.get(a.id)?.length ?? 0] as const);
  const all = [...counts, ["other", d.unclaimed] as const];

  // Go module layout: which go.mod files (if any) the analysis will use, and where.
  const goFiles = d.byAdapter.get("go")?.length ?? 0;
  const goLayout = goFiles > 0 ? describeGoLayout(root, process.env, listProjectFiles(root).paths) : null;
  const layoutLines = goLayout === null ? [] : goLayout.kind === "none"
    ? ["  go modules  none found; Go files are matched by directory name (inferred)"]
    : [
      `  go modules  ${goLayout.modules.length} module${goLayout.modules.length === 1 ? "" : "s"}` +
        (goLayout.kind === "workspace" ? " from go.work" : ""),
      ...goLayout.lines.map((line) => `              ${line}`),
      ...(goLayout.skipped > 0 ? [`              (+${goLayout.skipped} further go.mod files not analysed)`] : []),
    ];

  const w = Math.max(...rows.map((r) => r.name.length), ...all.map(([n]) => n.length));
  const out = [
    "blastradius doctor",
    "",
    "environment",
    ...rows.map((r) => `  ${r.status.padEnd(7)} ${r.name.padEnd(w)}  ${r.detail}`),
    "",
    `project  ${root}`,
    `  ${repo ? "git work tree (files from git, .gitignore respected)" : "not a git repository (files from a filesystem walk)"}`,
    ...all.map(([n, c]) => `  ${n.padEnd(w)}  ${c} file${c === 1 ? "" : "s"}`),
    ...layoutLines,
    existsSync(path.join(root, ".blastradius", "coverage-map.json"))
      ? "  coverage    collected (.blastradius/coverage-map.json)"
      : "  coverage    not collected; optional: run br coverage collect for more complete test lists",
    "",
  ];
  process.stdout.write(out.join("\n"));
  return 0;
}
