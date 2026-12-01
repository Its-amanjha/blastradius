import type { AnalysisLimits } from "../core/budget.js";

export function analysisControls(): {
  limits: AnalysisLimits;
  progress?: (line: string) => void;
} {
  const positive = (name: string): number | undefined => {
    const raw = process.env[name];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(name + " must be a positive integer.");
    return value;
  };
  return {
    limits: { files: positive("BLASTRADIUS_MAX_FILES"), milliseconds: positive("BLASTRADIUS_BUDGET_MS"),
      rssMiB: positive("BLASTRADIUS_BUDGET_RSS_MIB") },
    progress: process.stderr.isTTY ? line => { process.stderr.write(line + "\n"); } : undefined,
  };
}
