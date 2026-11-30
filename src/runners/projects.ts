import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Vitest project selection, read from the config file **as text**. The config is never imported
 * or executed (that would run project code). The reader is deliberately tolerant and simple:
 * it understands the common literal shape
 *
 *   projects: [ { test: { name: "main", dir: "src", include: ["**\/test.ts"], browser: { enabled: true } } }, ... ]
 *
 * and gives up (returns a note instead of a flag) on anything it can't read with confidence,
 * e.g. names built at runtime or projects imported from another file.
 */

export interface ProjectChoice {
  /** Extra runner arguments, e.g. ["--project=main"]. Empty when no selection is needed. */
  extra: string[];
  /** Human note when a selection could not be made safely. */
  note?: string;
}

interface VitestProject {
  name: string;
  browser: boolean;
  dir: string | null;
  include: string[];
}

const CONFIG_NAMES = [
  "vitest.config.ts", "vitest.config.mts", "vitest.config.cts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs",
  "vite.config.ts", "vite.config.mts", "vite.config.cts", "vite.config.js", "vite.config.mjs", "vite.config.cjs",
  "vitest.workspace.ts", "vitest.workspace.js", "vitest.workspace.mjs",
];

/** Remove // and /* *\/ comments, leaving string literals intact. */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Text from an opening bracket to its matching close (brackets inside strings are ignored). */
function balanced(text: string, open: number): string | null {
  const pairs: Record<string, string> = { "[": "]", "{": "}", "(": ")" };
  const stack: string[] = [];
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (pairs[c]) stack.push(pairs[c]!);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return text.slice(open, i + 1);
    }
  }
  return null;
}

/** Top-level `{ ... }` elements of an array literal. */
function topLevelObjects(arrayText: string): string[] {
  const out: string[] = [];
  for (let i = 1; i < arrayText.length - 1; i++) {
    if (arrayText[i] === "{") {
      const obj = balanced(arrayText, i);
      if (!obj) break;
      out.push(obj);
      i += obj.length - 1;
    }
  }
  return out;
}

function strings(listText: string): string[] {
  return [...listText.matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]!);
}

export function parseVitestProjects(source: string): VitestProject[] | null {
  const text = stripComments(source);
  const at = /\b(?:projects|workspace)\s*:\s*\[/.exec(text);
  if (!at) return null;
  const array = balanced(text, at.index + at[0].length - 1);
  if (!array) return null;
  return topLevelObjects(array).map((obj) => {
    const name = /\bname\s*:\s*["'`]([^"'`]+)["'`]/.exec(obj)?.[1] ?? "";
    const browserAt = /\bbrowser\s*:\s*\{/.exec(obj);
    const browserBlock = browserAt ? balanced(obj, browserAt.index + browserAt[0].length - 1) ?? "" : "";
    const browser = /\benabled\s*:\s*true\b/.test(browserBlock);
    const dir = /\bdir\s*:\s*["'`]([^"'`]+)["'`]/.exec(obj)?.[1] ?? null;
    const includeAt = /\binclude\s*:\s*\[/.exec(obj);
    const include = includeAt ? strings(balanced(obj, includeAt.index + includeAt[0].length - 1) ?? "") : [];
    return { name, browser, dir, include };
  });
}

/** Minimal glob: `**` spans directories, `*` stays within one, `?` is one character. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function projectMatches(project: VitestProject, relFile: string): boolean {
  if (project.include.length === 0) return true;
  const base = project.dir ? project.dir.replace(/^\.\//, "").replace(/\/$/, "") : "";
  if (base && !relFile.startsWith(`${base}/`)) return false;
  const inDir = base ? relFile.slice(base.length + 1) : relFile;
  return project.include.some((g) => globToRegExp(g.replace(/^\.\//, "")).test(inDir) || globToRegExp(g.replace(/^\.\//, "")).test(relFile));
}

/** Which vitest project should run `relFile` (posix, relative to `cwd`)? */
export function vitestProjectFor(cwd: string, relFile: string): ProjectChoice {
  const config = CONFIG_NAMES.map((n) => path.join(cwd, n)).find((p) => existsSync(p));
  if (!config) return { extra: [] };
  let projects: VitestProject[] | null;
  try {
    projects = parseVitestProjects(readFileSync(config, "utf8"));
  } catch {
    return { extra: [] };
  }
  if (!projects || projects.length === 0) return { extra: [] };
  const named = projects.filter((p) => p.name);
  const fits = named.filter((p) => !p.browser && projectMatches(p, relFile));
  if (fits.length === 1) return { extra: [`--project=${fits[0]!.name}`] };
  const names = named.map((p) => p.name).join(", ") || "(unnamed)";
  return { extra: [], note: `vitest projects: ${names}; add --project=<name> if needed` };
}
