import type {
  AffectedEntry,
  Confidence,
  NodeKind,
  Risk,
} from "../../core/model.js";

const RISK_ORDER: Record<Risk, number> = { high: 0, med: 1, low: 2 };

/** Plain codepoint comparison: never locale-dependent, so output is deterministic. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function riskRank(risk: Risk): number {
  return RISK_ORDER[risk];
}

/** Risk first, then distance, then a stable tiebreak on the report's own fields. */
export function compareAffected(a: AffectedEntry, b: AffectedEntry): number {
  return (
    riskRank(a.risk) - riskRank(b.risk) ||
    a.distance - b.distance ||
    compareStrings(a.symbol, b.symbol) ||
    compareStrings(a.file, b.file) ||
    compareStrings(a.id, b.id)
  );
}

/** `calculateTotal` (function) becomes `calculateTotal()`; packages stay as they are. */
export function symbolLabel(symbol: string, kind: NodeKind): string {
  switch (kind) {
    case "function":
    case "method":
    case "component":
    case "hook":
      return symbol.endsWith("()") ? symbol : `${symbol}()`;
    default:
      return symbol;
  }
}

export function confidenceLabel(confidence: Confidence): string {
  switch (confidence) {
    case "resolved":
      return "proven";
    case "inferred":
      return "inferred";
    default:
      return "unproven";
  }
}

/** Mirrors the terminal renderer: a path check is labelled `unvalidated`. */
export function validatedLabel(validated: string): string {
  return validated === "paths" ? "unvalidated" : "";
}

/** Last path segment of the analysed root, used as the repository label. */
export function repoName(root: string): string {
  const cleaned = root.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? "";
  if (last.length > 0) return last;
  return cleaned.length > 0 ? cleaned : "repository";
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

/** Comma grouping independent of the host locale. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Math.trunc(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
