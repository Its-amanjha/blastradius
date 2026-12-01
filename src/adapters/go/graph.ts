/**
 * Map a C4 `brgo` response into core graph objects (C1/C6). Type declarations
 * are `interface` when the declared type is an interface, otherwise `type`
 * (structs included, C6.5); package-level var/const use `variable`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { Graph, GraphEdge, GraphNode, NodeKind } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";
import type { BrgoDeclaration, BrgoReference, BrgoResponse } from "./brgo.js";
import { attachDispatch, type DispatchSite } from "./dispatch.js";
import { importDir, packageId } from "./list.js";
import type { GoListPackage, GoModule } from "./list.js";

const DYNAMIC_REASONS: Record<string, string> = {
  "interface-call": "interface method call",
  reflect: "reflect.Value.Call",
  plugin: "plugin.Open",
  "map-func-dispatch": "map[string]func dispatch",
};

function cmp(a: string, b: string): number {
  return compareStrings(a, b);
}

/** brgo's `kind` values are Go syntax kinds; model.ts has different names. */
export function declarationKind(decl: BrgoDeclaration, text: string | undefined): NodeKind {
  if (decl.test) return "test";
  switch (decl.kind) {
    case "func":
      return "function";
    case "method":
      return "method";
    case "type": {
      const line = text?.split(/\r?\n/)[decl.line - 1] ?? "";
      return /\binterface\b/.test(line) ? "interface" : "type";
    }
    case "var":
    case "const":
      return "variable";
    default:
      return "type";
  }
}

function sourceText(root: string, file: string, sources: Record<string, string> | undefined): string | undefined {
  if (sources?.[file] !== undefined) return sources[file];
  try {
    return readFileSync(path.join(root, file), "utf8");
  } catch {
    return undefined;
  }
}

/** Read each file at most once per call (one read per file, however many declarations name it). */
function sourceReader(root: string, sources: Record<string, string> | undefined): (file: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  return (file: string): string | undefined => {
    if (cache.has(file)) return cache.get(file);
    const text = sourceText(root, file, sources);
    cache.set(file, text);
    return text;
  };
}

export interface BrgoGraphResult extends Graph {
  /** Ids of packages that own at least one emitted symbol node (C6.7). */
  symbolPackages: string[];
}

/** Convert brgo output to the symbol-level portion of a Go graph. */
export interface PackageEntry {
  pkg: GoListPackage;
  module: GoModule;
}

export function brgoGraph(
  root: string,
  response: BrgoResponse,
  packages: readonly PackageEntry[],
  sources?: Record<string, string>,
): BrgoGraphResult {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const unverified: DispatchSite[] = [];
  const byId = new Map<string, GraphNode>();
  const symbolDirs = new Set<string>();
  const text = sourceReader(root, sources);

  function addNode(value: GraphNode): GraphNode {
    const previous = byId.get(value.id);
    if (previous) return previous;
    byId.set(value.id, value);
    nodes.push(value);
    return value;
  }

  const hasMain = packages.some((entry) => entry.pkg.Name === "main");
  for (const { pkg, module } of packages) {
    const dir = importDir(pkg, module);
    addNode({
      id: packageId(dir),
      kind: "package",
      name: dir,
      language: "go",
      file: dir,
      line: 1,
      granularity: "package",
    });
  }

  const decls = new Map<string, BrgoDeclaration>();
  for (const result of response.packages) {
    for (const decl of result.decls) {
      decls.set(decl.id, decl);
      const dir = path.posix.dirname(decl.file);
      symbolDirs.add(dir);
      addNode({
        id: decl.id,
        kind: declarationKind(decl, text(decl.file)),
        name: decl.name,
        language: "go",
        file: decl.file,
        line: decl.line,
        ...(decl.endLine > 0 ? { endLine: decl.endLine } : {}),
        exported: decl.test ? false : decl.exported,
        ...(decl.test ? { isTest: true } : {}),
        granularity: "symbol",
      });
    }
  }

  // One edge per (from, to, kind); keep the later site so a body use wins over a
  // signature use of the same type (the answer keys assert the body line).
  const refs = new Map<string, BrgoReference>();
  for (const result of response.packages) {
    for (const ref of result.refs) {
      const key = `${ref.from}\u0000${ref.to}\u0000${ref.kind}`;
      const previous = refs.get(key);
      if (!previous || ref.line > previous.line) refs.set(key, ref);
    }
  }
  for (const ref of refs.values()) {
    if (!byId.has(ref.from) || !byId.has(ref.to)) continue;
    edges.push({
      from: ref.from,
      to: ref.to,
      kind: ref.kind === "call" ? "calls" : "references",
      confidence: ref.resolution === "types" ? "resolved" : "inferred",
      file: ref.file,
      line: ref.line,
    });
  }
  for (const result of response.packages) {
    for (const site of result.dynamic) {
      unverified.push({
        file: site.file,
        line: site.line,
        reason: DYNAMIC_REASONS[site.reason] ?? site.reason,
        language: "go",
      });
    }
  }
  // Interface calls name the in-module types whose method set they could reach, so the
  // report can keep the sites a change could actually dispatch to.
  attachDispatch(unverified, nodes, text);

  // mainFunc: `func main` is an entry point.
  const mainIds = new Set(response.packages.map((result) => result.mainFunc).filter((id): id is string => id !== null));
  for (const id of mainIds) {
    const node = byId.get(id);
    const decl = decls.get(id);
    if (!node || !decl) continue;
    node.entry = { kind: "main", label: "func main", file: decl.file, line: decl.line };
  }

  for (const { pkg, module } of packages) {
    if (pkg.Name !== "main") continue;
    const dir = importDir(pkg, module);
    const node = byId.get(packageId(dir));
    if (!node) continue;
    const mainDecl = [...mainIds]
      .map((id) => decls.get(id))
      .find((decl) => decl !== undefined && path.posix.dirname(decl.file) === dir);
    const source = [...(pkg.GoFiles ?? [])].sort().find((name) => name === "main.go") ?? (pkg.GoFiles ?? [])[0] ?? "main.go";
    node.entry = {
      kind: "main",
      label: dir.startsWith("cmd/") ? "package main (cmd/**)" : "package main",
      file: mainDecl?.file ?? path.posix.join(dir === "." ? "" : dir, source),
      line: mainDecl?.line ?? 1,
    };
  }

  // Route registrations (C6.4): a synthetic node, an inferred edge to the
  // handler and an entry on the handler. The registering function -> handler
  // real reference is already mapped from brgo's `refs` above.
  for (const result of response.packages) {
    for (const reg of result.registrations) {
      // A registration in a test file is test scaffolding, not a production entry point.
      if (reg.file.endsWith("_test.go")) continue;
      const id = `route:${reg.pattern}`;
      const route = addNode({
        id,
        kind: "route",
        name: reg.pattern,
        language: "go",
        file: reg.file,
        line: reg.line,
        granularity: "symbol",
      });
      route.entry = { kind: "route", label: reg.pattern, file: reg.file, line: reg.line };
      if (reg.handler !== null && byId.has(reg.handler)) {
        edges.push({
          from: id,
          to: reg.handler,
          kind: "calls",
          confidence: "inferred",
          file: reg.file,
          line: reg.line,
        });
        const handler = byId.get(reg.handler);
        if (handler && !handler.entry) {
          handler.entry = {
            kind: "handler",
            label: `HTTP handler registered as ${reg.pattern}`,
            file: reg.file,
            line: reg.line,
          };
        }
      }
    }
  }

  // gRPC: every method of the registered implementation type is a handler.
  for (const result of response.packages) {
    for (const grpc of result.grpc) {
      const prefix = `${grpc.implType}.`;
      for (const [id, node] of byId) {
        if (!id.startsWith(prefix) || node.kind !== "method") continue;
        if (!node.entry) {
          node.entry = { kind: "handler", label: `gRPC handler (${grpc.register})`, file: grpc.file, line: grpc.line };
        }
      }
    }
  }

  // Library public API only when the module has no `package main`.
  if (!hasMain) {
    for (const [id, node] of byId) {
      if (node.kind !== "function" && node.kind !== "method" && node.kind !== "struct" && node.kind !== "interface" && node.kind !== "type") continue;
      if (!node.exported || node.isTest || path.posix.dirname(node.file) !== "." || node.entry) continue;
      const decl = decls.get(id);
      node.entry = {
        kind: "public-api",
        label: `public API ${decl?.name ?? node.name}`,
        file: node.file,
        line: node.line,
      };
    }
  }

  nodes.sort((a, b) => cmp(a.id, b.id));
  edges.sort((a, b) =>
    cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind) || cmp(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) ||
    cmp(a.confidence, b.confidence),
  );
  unverified.sort((a, b) => cmp(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || cmp(a.reason, b.reason));
  return { nodes, edges, unverified, symbolPackages: [...symbolDirs].sort(cmp) };
}
