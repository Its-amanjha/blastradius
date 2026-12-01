import { runCommand } from "../core/proc.js";
import { analysisControls } from "./budget.js";
import { analyzeCommand, display } from "./output.js";

export interface ChangedOptions {
  since?: string;
  language?: string;
  json?: boolean;
  out?: string;
  failOn?: string;
  top?: number;
  runnerAssist?: boolean;
}

const languages = new Map([["ts", "typescript"], ["py", "python"], ["go", "go"]]);

function refError(ref: string): Error {
  const shallow = runCommand("git", ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true";
  return new Error(shallow
    ? `--since ${ref}: history is shallow. Run git fetch --unshallow, or pass an available commit.`
    : `--since ${ref}: no such ref. Run git fetch --tags, or pass a commit.`);
}

export async function runChanged(options: ChangedOptions): Promise<number> {
  const filter = options.language ?? "all";
  const language = languages.get(filter);
  if (filter !== "all" && !language) throw new Error("--lang must be ts, py, go or all.");
  const failOn = options.failOn ?? "none";
  if (!["none", "med", "high"].includes(failOn)) throw new Error("--fail-on must be none, med or high.");
  let report;
  try {
    report = await display(analyzeCommand({
      ...analysisControls(),
      mode: { kind: "changed", ref: options.since ?? "HEAD" },
      languages: language ? [language] : undefined,
      runnerGateOpen: options.runnerAssist === true,
    }), options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.since !== undefined && /git diff against |bad revision|ambiguous argument/.test(message)) {
      throw refError(options.since);
    }
    throw error;
  }
  if (failOn === "none") return 0;
  if (report.affected.some(item => item.risk === "high")) return 2;
  return failOn === "med" && report.affected.some(item => item.risk === "med") ? 1 : 0;
}
