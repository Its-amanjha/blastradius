/**
 * pytest's `testpaths`: where the project says its tests live. A `test_*.py` file outside them
 * (`aiohttp/test_utils.py`, a helper module in the package) is not collected by `pytest`, so it is
 * not suggested as a test to run.
 *
 * Read from the first config pytest itself would use: `pytest.ini`, `pyproject.toml`
 * (`[tool.pytest.ini_options]`), `tox.ini` (`[pytest]`), `setup.cfg` (`[tool:pytest]`).
 * Anything unreadable or absent means "no restriction", exactly as before.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

/** Section header and file, in pytest's lookup order. */
const SOURCES: Array<[file: string, section: string]> = [
  ["pytest.ini", "pytest"],
  ["pyproject.toml", "tool.pytest.ini_options"],
  ["tox.ini", "pytest"],
  ["setup.cfg", "tool:pytest"],
];

function read(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Lines of `[section]` up to the next header. */
function sectionBody(text: string, section: string): string[] | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `[${section}]`);
  if (start < 0) return null;
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*\[/.test(line)) break;
    out.push(line);
  }
  return out;
}

/** `testpaths` from an ini-style body: `testpaths = a b` or a key followed by indented lines. */
function iniValue(body: string[]): string[] | null {
  for (let i = 0; i < body.length; i += 1) {
    const match = /^testpaths\s*[=:]\s*(.*)$/.exec(body[i]!.trim());
    if (!match) continue;
    const words = [match[1]!];
    for (let j = i + 1; j < body.length && /^\s+\S/.test(body[j]!); j += 1) words.push(body[j]!);
    return words.join(" ").split(/[\s,]+/).filter(Boolean);
  }
  return null;
}

/** `testpaths = ["tests", "integration"]` (possibly spanning lines) from a TOML body. */
function tomlValue(body: string[]): string[] | null {
  const text = body.join("\n");
  const match = /^\s*testpaths\s*=\s*(\[[\s\S]*?\]|"[^"]*"|'[^']*')/m.exec(text);
  if (!match) return null;
  return [...match[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]!).filter(Boolean);
}

/** `python_files` from an ini-style or TOML body (space separated or a list), or null. */
function pythonFilesValue(body: string[], toml: boolean): string[] | null {
  if (toml) {
    const match = /^\s*python_files\s*=\s*(\[[\s\S]*?\]|"[^"]*"|'[^']*')/m.exec(body.join("\n"));
    if (!match) return null;
    const values = [...match[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]!);
    return values.flatMap((value) => value.split(/\s+/)).filter(Boolean);
  }
  for (let i = 0; i < body.length; i += 1) {
    const match = /^python_files\s*[=:]\s*(.*)$/.exec(body[i]!.trim());
    if (!match) continue;
    const words = [match[1]!];
    for (let j = i + 1; j < body.length && /^\s+\S/.test(body[j]!); j += 1) words.push(body[j]!);
    return words.join(" ").split(/\s+/).filter(Boolean);
  }
  return null;
}

/** What pytest collects: `testpaths` (null: everywhere) and `python_files` globs. */
export interface PytestCollection {
  testpaths: string[] | null;
  pythonFiles: string[];
}

/**
 * The project's pytest collection rules, or null when no pytest config section exists (a
 * project that may not use pytest keeps the generic test-file rule).
 */
export function pytestCollection(root: string): PytestCollection | null {
  for (const [file, section] of SOURCES) {
    const text = read(path.join(root, file));
    if (text === null) continue;
    const body = sectionBody(text, section);
    if (body === null) continue;
    const toml = file.endsWith(".toml");
    return {
      testpaths: pytestTestpaths(root),
      pythonFiles: pythonFilesValue(body, toml) ?? ["test_*.py", "*_test.py"],
    };
  }
  return null;
}

/** True when a file's base name matches one of pytest's `python_files` globs. */
export function matchesPythonFiles(file: string, globs: readonly string[]): boolean {
  const base = file.slice(file.lastIndexOf("/") + 1);
  return globs.some((glob) => {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, (ch) => "\\" + ch);
    const re = new RegExp("^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
    return re.test(base);
  });
}

/** Posix directory prefixes relative to `root`, or null when pytest has no `testpaths`. */
export function pytestTestpaths(root: string): string[] | null {
  for (const [file, section] of SOURCES) {
    const text = read(path.join(root, file));
    if (text === null) continue;
    const body = sectionBody(text, section);
    // pytest stops at the first file that has its section, even without `testpaths`.
    if (body === null) {
      if (file === "pytest.ini" && text.trim() !== "") return null;
      continue;
    }
    const values = file.endsWith(".toml") ? tomlValue(body) : iniValue(body);
    if (!values || values.length === 0) return null;
    // Globs are rare; a value with one is not a plain prefix, so the restriction is dropped.
    if (values.some((value) => /[*?[]/.test(value))) return null;
    return values.map((value) => value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""));
  }
  return null;
}

/** True when `file` (posix, relative) lies inside one of `paths`. */
export function insideTestpaths(file: string, paths: readonly string[]): boolean {
  return paths.some((dir) => dir === "" || dir === "." || file === dir || file.startsWith(dir + "/"));
}
