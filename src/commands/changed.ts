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

export async function runChanged(options: ChangedOptions): Promise<number> {
  const filter = options.language ?? "all";
  const language = languages.get(filter);
  if (filter !== "all" && !language) throw new Error("--lang must be ts, py, go or all.");
  const failOn = options.failOn ?? "none";
  if (!["none", "med", "high"].includes(failOn)) throw new Error("--fail-on must be none, med or high.");
  const report = await display(analyzeCommand({
    ...analysisControls(),
    mode: { kind: "changed", ref: options.since ?? "HEAD" },
    languages: language ? [language] : undefined,
    runnerGateOpen: options.runnerAssist === true,
  }), options);
  if (failOn === "none") return 0;
  if (report.affected.some(item => item.risk === "high")) return 2;
  return failOn === "med" && report.affected.some(item => item.risk === "med") ? 1 : 0;
}
