/**
 * Entry points for Python (brief §5): Flask/FastAPI routes, Django URL wiring, Celery tasks,
 * CLI commands and `__all__` public API.
 *
 * The fixture answer keys (CONTRACTS C2/C6) list the registration site in `EntryInfo.file` /
 * `EntryInfo.line`, so a route entry points at its decorator line and a Django entry at the
 * `path(...)` line.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { FileRef } from "../../core/adapter.js";
import type { NodeId } from "../../core/model.js";
import type { PyCall, PyDecl } from "./facts.js";
import { isTestFile, ModuleIndex } from "./modules.js";
import type { Project } from "./project.js";

export interface ProjectMeta {
  /** pyproject.toml declares `[project]` — the project is an installable library. */
  library: boolean;
  /** `[project.scripts]` / `[project.entry-points.console_scripts]` name -> "module:func". */
  scripts: Array<{ name: string; target: string }>;
}

const ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
  "websocket",
  "route",
]);
const FRAMEWORK_FACTORIES = new Set([
  "Flask",
  "FastAPI",
  "APIRouter",
  "Blueprint",
  "Quart",
  "Sanic",
  "Starlette",
]);
const DJANGO_URL_TAILS = new Set(["path", "re_path", "url"]);

/** Read the bits of pyproject.toml entry detection needs, without a TOML parser. */
export function readProjectMeta(root: string): ProjectMeta {
  let text = "";
  try {
    text = readFileSync(path.join(root, "pyproject.toml"), "utf8");
  } catch {
    return { library: false, scripts: [] };
  }
  const scripts: Array<{ name: string; target: string }> = [];
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      section = line.replace(/\s+/g, "");
      continue;
    }
    if (section !== "[project.scripts]" && section !== '[project.entry-points."console_scripts"]') continue;
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']/.exec(line);
    if (match) scripts.push({ name: match[1]!, target: match[2]! });
  }
  return { library: /^\s*\[project\]\s*$/m.test(text), scripts };
}

export function collectEntries(project: Project, candidates: FileRef[], meta: ProjectMeta): void {
  for (const ref of candidates) {
    const facts = project.factsOf(ref.path);
    if (!facts || facts.error !== null) continue;
    const decls = project.declsOf(ref.path);
    const isTest = isTestFile(ref.path);

    for (const info of decls.values()) {
      const decl = info.decl;
      if (isTest) continue;

      // Routes from decorators: @<router>.<method>("/path").
      for (let i = 0; i < decl.decorators.length; i += 1) {
        const decorator = decl.decorators[i]!;
        const tail = decorator.slice(decorator.lastIndexOf(".") + 1);
        const line = decl.decoratorLines[i] ?? decl.line;

        if (ROUTE_METHODS.has(tail) && isFrameworkTarget(project, ref.path, decorator)) {
          const routePath = decl.decoratorArgs[decorator] ?? "";
          const method = tail === "websocket" ? "WS" : tail.toUpperCase();
          project.attachEntry(info.id, {
            kind: "route",
            label: `${method} ${routePath}`,
            file: ref.path,
            line,
          });
        } else if (tail === "api_view") {
          project.attachEntry(info.id, { kind: "route", label: `HTTP view ${decl.name}`, file: ref.path, line });
        } else if (tail === "task" || tail === "shared_task" || tail === "actor") {
          const label = tail === "actor" ? `dramatiq actor ${decl.name}` : `celery task ${decl.name}`;
          project.attachEntry(info.id, { kind: "task", label, file: ref.path, line });
        } else if (tail === "command") {
          // Click/Typer: @click.command(), @app.command(), @group.command().
          project.attachEntry(info.id, { kind: "cli", label: `cli ${decl.name}`, file: ref.path, line });
        }
      }
      if (info.kind === "class" && isManagementCommand(project, ref.path, decl)) {
        const base = ref.path.slice(ref.path.lastIndexOf("/") + 1).replace(/\.py$/, "");
        project.attachEntry(info.id, { kind: "cli", label: `management command ${base}`, file: ref.path, line: decl.line });
      }
    }

    if (ref.path.slice(ref.path.lastIndexOf("/") + 1) === "urls.py") {
      collectDjango(project, ref.path, facts.calls);
    }

    collectPublicApi(project, ref.path, meta, isTest);

    // `if __name__ == "__main__":` -- every function it calls is a CLI entry point, filed
    // under the module that wraps it (brief §5; the py-basic key expects `run`).
    if (facts.mainBlock && facts.mainBlockLine !== null) {
      const module = project.index.get(ref.path);
      const fallback = ref.path.replace(/\.py$/, "").split("/").join(".");
      const label = `python -m ${module?.name || fallback}`;
      for (const call of facts.calls) {
        if (call.inMainBlock !== true || call.callee === null) continue;
        const target = project.resolveName(ref.path, call.callee);
        if (!target) continue;
        const info = project.decl(target.file, target.qualname);
        if (!info || (info.decl.kind !== "function" && info.decl.kind !== "async_function")) continue;
        project.attachEntry(info.id, { kind: "cli", label, file: ref.path, line: facts.mainBlockLine });
      }
    }
  }

  for (const script of meta.scripts) {
    const [moduleName, func] = script.target.split(":");
    if (!moduleName) continue;
    const target = resolveScriptTarget(project.index, moduleName, func);
    if (!target) continue;
    const info = project.decl(target.file, target.qualname);
    if (!info) continue;
    project.attachEntry(info.id, { kind: "cli", label: `console script ${script.name}`, file: target.file, line: info.decl.line });
  }
}

/** `router = APIRouter()` (traced), or a name-only match when the assignment is unknown. */
function isFrameworkTarget(project: Project, file: string, decorator: string): boolean {
  const head = decorator.slice(0, decorator.lastIndexOf("."));
  if (head === "") return false;
  const facts = project.factsOf(file);
  const assigned = facts?.assigns.find((a) => a.name === head.split(".")[0]);
  if (!assigned) return true; // name-only matching (brief §5)
  const factory = assigned.value.slice(assigned.value.lastIndexOf(".") + 1);
  return FRAMEWORK_FACTORIES.has(factory);
}

function isManagementCommand(project: Project, file: string, decl: PyDecl): boolean {
  if (!/(^|\/)management\/commands\/[^/]+\.py$/.test(file)) return false;
  if (decl.kind !== "class") return false;
  return decl.bases.some((b) => b.slice(b.lastIndexOf(".") + 1) === "BaseCommand");
}

/** Django: `path("checkout/", checkout_view)` / `path("x/", View.as_view())`. */
function collectDjango(project: Project, file: string, calls: PyCall[]): void {
  for (const call of calls) {
    const callee = call.callee;
    if (callee === null) continue;
    const tail = callee.slice(callee.lastIndexOf(".") + 1);
    if (!DJANGO_URL_TAILS.has(tail)) continue;
    const pattern = call.args[0]?.str;
    if (pattern === undefined) continue;
    const view = call.args[1];
    if (!view) continue;
    const target = resolveView(project, file, view.dotted, view.text);
    if (!target) continue;
    const label = `HTTP view ${pattern.startsWith("/") ? pattern : `/${pattern}`}`;
    project.attachEntry(target.id, { kind: "route", label, file, line: call.line });
  }
}

function resolveView(project: Project, file: string, dotted: string | undefined, text: string): { id: NodeId } | null {
  if (dotted) {
    const resolved = project.resolveName(file, dotted);
    if (resolved) return { id: `${resolved.file}#${resolved.qualname}` };
  }
  const asView = /^([A-Za-z_][\w.]*)\.as_view\(/.exec(text);
  if (asView) {
    const resolved = project.resolveName(file, asView[1]!);
    if (resolved) return { id: `${resolved.file}#${resolved.qualname}` };
  }
  return null;
}

/** `__all__` in a library: public API entry for each re-exported name. */
function collectPublicApi(project: Project, file: string, meta: ProjectMeta, isTest: boolean): void {
  if (!meta.library || isTest) return;
  const facts = project.factsOf(file);
  if (!facts || facts.dunderAll.length === 0) return;
  const module = project.index.get(file);
  if (!module) return;
  const distributed = file.startsWith("src/") || module.parts.length > 0;
  if (!distributed) return;

  for (const name of facts.dunderAll) {
    const local = project.topLevel(file, name);
    const resolved = local ? { file, qualname: local.decl.qualname } : project.resolveImported(file, name)?.resolved ?? null;
    if (!resolved) continue;
    const info = project.decl(resolved.file, resolved.qualname);
    if (!info) continue;
    project.attachEntry(info.id, {
      kind: "public-api",
      label: `${module.name}.${name}`,
      file,
      line: facts.dunderAllLine ?? 1,
    });
  }
}

function resolveScriptTarget(index: ModuleIndex, moduleName: string, func: string | undefined): { file: string; qualname: string } | null {
  const module = index.resolve("", moduleName, 0);
  if (!module) return null;
  if (!func) return null;
  return { file: module.file, qualname: func };
}
