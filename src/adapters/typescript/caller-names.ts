import ts from "typescript";
import { parse } from "./syntax.js";
import type { Analysis } from "./modules.js";

const defaultMember = /\.\s*default\b|\[\s*["']default["']/;
export interface CallerSpellings {
  filter: string;
  calls: string;
  defaultMember: boolean;
  aliases: Array<[string, string]>;
  forwarded: Array<[string, string]>;
  namespaces: string[];
}

function nameBits(name: string, bytes: number): [number, number] {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 16777619);
  const mask = bytes * 8 - 1;
  return [hash & mask, (hash >>> 16) & mask];
}

function aliasPairs(text: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  if (text.includes("as")) {
    for (const hit of text.matchAll(/(?<![\p{ID_Continue}$])([\p{ID_Continue}$]+)\s+as\s+([\p{ID_Continue}$]+)/gu)) {
      pairs.push([hit[1]!, hit[2]!]);
    }
  }
  for (const hit of text.matchAll(/\b(?:const|let|var)\s+([\p{ID_Continue}$]+)\s*=\s*(?:[\p{ID_Continue}$]+\.)?([\p{ID_Continue}$]+)\s*[;\n]/gu)) {
    pairs.push([hit[2]!, hit[1]!]);
  }
  if (text.includes("require")) {
    for (const hit of text.matchAll(/\{([^{}]+)\}\s*=\s*require\s*\(/g)) {
      for (const pair of hit[1]!.matchAll(/([\p{ID_Continue}$]+)\s*:\s*([\p{ID_Continue}$]+)/gu)) {
        pairs.push([pair[1]!, pair[2]!]);
      }
    }
  }
  return pairs;
}

function forwardedAliases(text: string, pairs: Array<[string, string]>): Array<[string, string]> {
  if (!pairs.length || !/\bexports?\b/.test(text)) return [];
  const published = new Set<string>();
  const capture = (value: string) => {
    for (const [name] of value.matchAll(/[\p{ID_Continue}$]+/gu)) published.add(name);
  };
  for (const match of text.matchAll(/\bexport\s*(?:\{([^{}]*)\}|(?:const|let|var|default)\s+([^;\r\n]*))/g)) {
    capture(match[1] ?? match[2] ?? "");
  }
  for (const match of text.matchAll(/\b(?:module\s*\.\s*)?exports\s*(?:=\s*\{([^{}]*)\}|([^;\r\n]*))/g)) {
    capture(match[1] ?? match[2] ?? "");
  }
  return pairs.filter(([, name]) => published.has(name));
}

function namespaceExports(text: string): string[] {
  return [...text.matchAll(/\bexport\s*\*\s+as\s+([\p{ID_Continue}$]+)/gu)].map(match => match[1]!);
}

function decodedIdentifiers(text: string): string {
  return text.replace(/\\u(?:([\da-f]{4})|\{([\da-f]+)\})/gi, (_, short: string | undefined, long: string | undefined) => {
    const code = Number.parseInt(short ?? long!, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
  });
}

export function extractCallerSpellings(text: string): CallerSpellings {
  text = decodedIdentifiers(text);
  const smallSource = text.length < 4096;
  const filter = Buffer.alloc(smallSource ? 128 : 512);
  const calls = Buffer.alloc(smallSource ? 32 : 256);
  const add = (bytes: Buffer, word: string) => {
    for (const bit of nameBits(word, bytes.length)) bytes[bit >>> 3] = bytes[bit >>> 3]! | (1 << (bit & 7));
  };
  for (const { 0: word, index } of text.matchAll(/[\p{ID_Continue}$]+/gu)) {
    add(filter, word);
    let end = index + word.length;
    while (/\s/.test(text.charAt(end))) end++;
    if (text[end] !== "(") continue;
    let before = index - 1;
    while (/[ \t]/.test(text.charAt(before))) before--;
    if (text[before] !== "." || text.slice(before - 2, before + 1) === "...") add(calls, word);
  }
  const aliases = aliasPairs(text);
  return {
    filter: filter.toString("base64"), calls: calls.toString("base64"),
    defaultMember: defaultMember.test(text), aliases,
    forwarded: forwardedAliases(text, aliases), namespaces: namespaceExports(text),
  };
}

/** False positives admit extra candidates. The filter cannot discard a present spelling. */
export function mightMention(spellings: CallerSpellings | undefined, names: Iterable<string>, callsOnly = false): boolean {
  if (!spellings) return true;
  const bytes = Buffer.from(callsOnly ? spellings.calls : spellings.filter, "base64");
  for (const name of names) {
    if (!callsOnly && name === "default") {
      if (spellings.defaultMember) return true;
      continue;
    }
    if (/[^\p{ID_Continue}$]/u.test(name)) return true;
    if (nameBits(name, bytes.length).every(bit => (bytes[bit >>> 3]! & (1 << (bit & 7))) !== 0)) return true;
  }
  return false;
}

/** Conservative spelling closure. Resolution still proves each edge. */
export function callerNames(analysis: Analysis, files: ReadonlySet<string>, targets: readonly string[],
  directUsers: (file: string) => Iterable<string>, seedsByFile?: ReadonlyMap<string, Set<string>>): { names: Set<string>; bindings: Set<string>; locals: Map<string, Set<string>> } {
  const names = new Set(targets.map(id => id.slice(id.indexOf("#") + 1).split(".").at(-1)!));
  const sourceText = (file: string) => {
    const ref = analysis.files.get(file);
    return ref && analysis.inputs.readSource(ref.abs) || "";
  };
  const checkpoint = () => {
    const budget = analysis.ctx.analysisBudget;
    if (!budget || budget.checkpoint()) return true;
    budget.omit(files);
    return false;
  };
  const defaultFiles = new Set<string>();
  const importedDefaults = new Set<string>();
  const defaultAccess = new Set<string>();
  const namespaceDefaults = new Set<string>();
  for (const id of targets) {
    const [file, qualified] = id.split("#", 2);
    if (!file || !qualified || qualified.includes(".")) continue;
    const text = sourceText(file);
    if (qualified === "default") defaultFiles.add(file);
    if (!/\bexport\s+default\b/.test(text)) continue;
    for (const node of parse(file, text).statements) {
      if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression) && node.expression.text === qualified) {
        defaultFiles.add(file);
      }
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === qualified &&
          node.modifiers?.some(token => token.kind === ts.SyntaxKind.DefaultKeyword)) defaultFiles.add(file);
    }
  }
  const parsed = new Map<string, ts.SourceFile>();
  for (const provider of defaultFiles) {
    if (!checkpoint()) break;
    for (const file of directUsers(provider)) {
      const ref = analysis.files.get(file);
      if (!ref || !checkpoint()) break;
      const text = sourceText(file);
      const accessesDefault = defaultMember.test(decodedIdentifiers(text));
      if (accessesDefault && /\b(?:import|require)\s*\(/.test(text)) defaultAccess.add(file);
      if (!/\b(?:import|export)\b/.test(text)) continue;
      const source = parsed.get(file) ?? parse(file, text);
      parsed.set(file, source);
      for (const node of source.statements) {
        if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) ||
            !node.moduleSpecifier || !ts.isStringLiteralLike(node.moduleSpecifier)) continue;
        if (analysis.resolve(node.moduleSpecifier.text, ref.abs) !== provider) continue;
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause;
          if (clause?.name) importedDefaults.add(clause.name.text);
          if (accessesDefault && clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) defaultAccess.add(file);
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const item of clause.namedBindings.elements) {
              if (item.propertyName?.text === "default") importedDefaults.add(item.name.text);
            }
          }
        } else if (node.exportClause && ts.isNamespaceExport(node.exportClause)) {
          namespaceDefaults.add(file);
        } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const item of node.exportClause.elements) {
            if ((item.propertyName ?? item.name).text !== "default") continue;
            if (item.name.text === "default") defaultFiles.add(file);
            else importedDefaults.add(item.name.text);
          }
        }
      }
    }
  }
  const aliases = new Map<string, Set<string>>();
  const add = (from: string, to: string) => {
    if (from === to || from === "default") return;
    const list = aliases.get(from) ?? new Set<string>();
    list.add(to);
    aliases.set(from, list);
  };
  const namespaces = new Set<string>();
  const localAliases = new Map<string, Array<[string, string]>>();
  for (const file of files) {
    if (!checkpoint()) break;
    const spellings = analysis.facts.get(file)?.spellings;
    const pairs = spellings?.aliases ?? aliasPairs(sourceText(file));
    if (pairs.length) localAliases.set(file, pairs);
    for (const [from, to] of spellings?.forwarded ?? forwardedAliases(sourceText(file), pairs)) add(from, to);
    for (const namespace of spellings?.namespaces ?? namespaceExports(sourceText(file))) namespaces.add(namespace);
  }
  const expand = (set: Set<string>) => {
    for (const name of set) for (const alias of aliases.get(name) ?? []) set.add(alias);
  };
  for (const name of importedDefaults) names.add(name);
  expand(names);
  if (defaultFiles.size) names.delete("default");
  const bindings = new Set([...names, ...namespaces]);
  if (defaultFiles.size) bindings.add("default");
  expand(bindings);
  for (const file of namespaceDefaults) {
    if (!checkpoint()) break;
    for (const user of directUsers(file)) {
      if (namespaceDefaults.has(user)) continue;
      namespaceDefaults.add(user);
      if (analysis.facts.get(user)?.spellings?.defaultMember) defaultAccess.add(user);
    }
  }
  const locals = new Map<string, Set<string>>();
  for (const file of files) {
    if (!checkpoint()) break;
    const seeds = seedsByFile?.get(file);
    let local = seeds && new Set([...seeds, ...importedDefaults]);
    if (local) {
      expand(local);
      if (defaultFiles.size) local.delete("default");
    }
    if (defaultAccess.has(file)) (local ??= new Set(names)).add("default");
    const pairs = localAliases.get(file) ?? [];
    let changed: boolean;
    do {
      changed = false;
      for (const [from, to] of pairs) {
        if (from === "default" || !(local ?? names).has(from) || (local ?? names).has(to)) continue;
        (local ??= new Set(names)).add(to);
        bindings.add(to);
        changed = true;
      }
    } while (changed && checkpoint());
    if (local) locals.set(file, local);
  }
  return { names, bindings, locals };
}

export function mentions(text: string, names: ReadonlySet<string>): boolean {
  text = decodedIdentifiers(text);
  if (names.has("default") && defaultMember.test(text)) return true;
  for (const name of names) if (name !== "default" && text.includes(name)) return true;
  return false;
}
