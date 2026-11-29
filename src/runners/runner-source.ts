import { readFileSync } from "node:fs";
import path from "node:path";
import { run } from "../core/proc.js";
import { isJsTestFile } from "./paths.js";
import { removeQuietly } from "./validate.js";

/**
 * Runner-native selectors. Both load the project's runner config, so callers must only reach
 * this module with the runner gate open. Results are absolute paths of selected test files.
 */
export function jestRelated(bin: string, cwd: string, changedAbs: string[]): string[] {
  const r = run(process.execPath, [bin, "--findRelatedTests", ...changedAbs, "--listTests"], {
    cwd,
    timeoutMs: 180_000,
  });
  if (!r.ok) return [];
  const text = r.stdout.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    // older jest builds print plain lines
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && isJsTestFile(line))
    .map((line) => path.resolve(cwd, line));
}

/**
 * Vitest has no "list tests related to these sources" mode (as of v5 `list` does not accept
 * `--related`), so the only CLI way to learn the selection is `vitest related`. The runner gate
 * is what makes this acceptable; it is the user's own test runner and only runs on request.
 */
export function vitestRelated(bin: string, cwd: string, changedRel: string[], outputFile: string): string[] {
  const r = run(process.execPath, [bin, "related", ...changedRel, "--run", "--reporter=json", `--outputFile=${outputFile}`], {
    cwd,
    timeoutMs: 600_000,
  });
  const files: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(outputFile, "utf8")) as {
      testResults?: Array<{ name?: unknown; testFilePath?: unknown }>;
    };
    for (const result of parsed.testResults ?? []) {
      const name = typeof result.name === "string" ? result.name : result.testFilePath;
      if (typeof name === "string") files.push(path.resolve(cwd, name));
    }
  } catch {
    // fall through to stdout parsing
  }
  removeQuietly(outputFile);
  if (files.length > 0) return files;
  if (!r.ok) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && isJsTestFile(line))
    .map((line) => path.resolve(cwd, line));
}
