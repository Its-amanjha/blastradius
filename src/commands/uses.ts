import { readFileSync } from "node:fs";
import path from "node:path";
import { analyzeCommand, display } from "./output.js";

/**
 * A `file#symbol` target is resolved through the declaration inventory, which is
 * not complete in every mode. Find the declaration line in the file itself and
 * use the `file:line` form, which asks the adapter for the symbol directly.
 */
function declarationLine(file: string, name: string): number | undefined {
  try {
    const text = readFileSync(path.resolve(process.cwd(), file), "utf8");
    const simple = name.slice(name.lastIndexOf(".") + 1);
    const pattern = new RegExp(`\\b${simple.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`);
    const index = text.split(/\r?\n/).findIndex((line) => pattern.test(line));
    return index < 0 ? undefined : index + 1;
  } catch {
    return undefined;
  }
}

export async function runUses(target: string, depth?: number, json?: boolean): Promise<number> {
  const hash = target.indexOf("#");
  let resolved = target;
  if (hash > 0) {
    const file = target.slice(0, hash);
    const line = declarationLine(file, target.slice(hash + 1));
    if (line !== undefined) resolved = `${file}:${line}`;
  }
  await display(analyzeCommand({ mode: { kind: "uses", target: resolved }, maxDepth: depth, runnerGateOpen: false }), { json });
  return 0;
}
