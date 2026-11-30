/**
 * An interface method call is a site the Go adapter cannot follow: the receiver's concrete
 * type is only known at run time. To keep "Can't prove" useful, every interface call also
 * carries the declarations it could reach: the in-module types whose method set satisfies the
 * interface the call goes through, plus their methods. The report keeps such a site only when
 * the run reached one of those declarations, so a change to an implementation keeps the call
 * sites that could dispatch to it.
 *
 * This is syntax plus the declaration graph: method sets are compared by name, and an
 * interface whose body is not fully modelled (embedded interfaces, type sets) is skipped
 * rather than guessed.
 */

import type { GraphNode, Unverified } from "../../core/model.js";
import { compareStrings } from "../../core/paths.js";

export interface DispatchSite extends Unverified {
  /** In-module declarations this site could reach (satisfying types and their methods). */
  reaches?: string[];
}

const REASON = "interface method call";
/** A selector call on a line: `x.Write(...)`, `a.b.Run(...)`. */
const CALL = /\.\s*([A-Za-z_]\w*)\s*\(/g;
/** A method entry in an interface body. */
const METHOD = /^([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/;

function calledNames(line: string): string[] {
  return [...line.matchAll(CALL)].map((match) => match[1] ?? "").filter((name) => name !== "");
}

/** Method names an interface requires, or undefined when its body is not fully modelled. */
export function interfaceMethods(text: string, line: number, endLine: number): string[] | undefined {
  const lines = text.split(/\r?\n/);
  const first = Math.max(0, line - 1);
  const last = Math.max(first, Math.min(endLine - 1, lines.length - 1));
  const names: string[] = [];
  if (last === first) {
    // `type Writer interface{ Write(Item) error }`: the body is on the declaration line.
    const single = lines[first] ?? "";
    const body = single.slice(single.indexOf("interface") + "interface".length);
    for (const match of body.matchAll(/(?:^|[\s{;(])([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/g)) {
      names.push(match[1] ?? "");
    }
    return names.filter((name) => name !== "").length ? names.filter((name) => name !== "") : undefined;
  }
  for (let index = first; index <= last; index += 1) {
    const code = (lines[index] ?? "").replace(/\/\/.*$/, "").trim();
    if (!code || code === "{" || code === "}" || /\binterface\b[^{]*\{$/.test(code)) continue;
    const method = METHOD.exec(code);
    if (method) {
      names.push(method[1] ?? "");
      continue;
    }
    // An embedded interface or a type set: the full method set is not in this body.
    return undefined;
  }
  return names.length ? names : undefined;
}

/**
 * Attach `reaches` to every interface-call site that has a satisfying in-module type.
 * Sites whose interface lives outside the module, or whose body is not modelled, stay bare.
 */
export function attachDispatch(
  sites: Unverified[],
  nodes: readonly GraphNode[],
  source: (file: string) => string | undefined,
): void {
  const dynamic = sites.filter((site) => site.reason === REASON && site.line !== undefined);
  if (dynamic.length === 0) return;

  // Type id -> its method node ids, from the method declarations brgo reported.
  const methodsOf = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.kind !== "method") continue;
    const dot = node.id.lastIndexOf(".");
    if (dot <= node.id.lastIndexOf("#")) continue;
    const type = node.id.slice(0, dot);
    const list = methodsOf.get(type) ?? [];
    list.push(node.id);
    methodsOf.set(type, list);
  }
  if (methodsOf.size === 0) return;

  // Method name -> interfaces that require it, with the full set each one requires.
  const required = new Map<string, string[]>();
  const byMethod = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.kind !== "interface") continue;
    const text = source(node.file);
    if (text === undefined) continue;
    const names = interfaceMethods(text, node.line, node.endLine ?? node.line);
    if (!names) continue;
    required.set(node.id, names);
    for (const name of names) {
      const list = byMethod.get(name) ?? [];
      if (!list.includes(node.id)) list.push(node.id);
      byMethod.set(name, list);
    }
  }
  if (required.size === 0) return;

  const types = [...methodsOf].map(([type, ids]) =>
    [type, new Set(ids.map((id) => id.slice(id.lastIndexOf(".") + 1)))] as const);
  const satisfied = new Map<string, string[]>();
  const satisfying = (iface: string): string[] => {
    const cached = satisfied.get(iface);
    if (cached) return cached;
    const needed = required.get(iface) ?? [];
    const out = types.filter(([, names]) => needed.every((name) => names.has(name))).map(([type]) => type);
    satisfied.set(iface, out);
    return out;
  };

  for (const site of dynamic) {
    const text = source(site.file);
    if (text === undefined) continue;
    const line = text.split(/\r?\n/)[(site.line ?? 1) - 1] ?? "";
    const reached = new Set<string>();
    for (const name of calledNames(line)) {
      for (const iface of byMethod.get(name) ?? []) {
        for (const type of satisfying(iface)) {
          reached.add(type);
          for (const id of methodsOf.get(type) ?? []) reached.add(id);
        }
      }
    }
    if (reached.size) (site as DispatchSite).reaches = [...reached].sort(compareStrings);
  }
}
