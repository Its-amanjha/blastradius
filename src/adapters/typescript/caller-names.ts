import ts from "typescript";
import { parse } from "./syntax.js";
import type { Analysis } from "./modules.js";

const spellingBits = 4096;
export interface CallerSpellings {
  filter: string;
  escaped: boolean;
  aliases: Array<[string, string]>;
  namespaces: string[];
}

function nameBits(name: string): [number, number] {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 16777619);
  return [hash & (spellingBits - 1), (hash >>> 16) & (spellingBits - 1)];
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

function namespaceExports(text: string): string[] {
  return [...text.matchAll(/\bexport\s*\*\s+as\s+([\p{ID_Continue}$]+)/gu)].map(match => match[1]!);
}

export function extractCallerSpellings(text: string): CallerSpellings {
  const filter = Buffer.alloc(spellingBits / 8);
  for (const [word] of text.matchAll(/[\p{ID_Continue}$]+/gu)) {
    for (const bit of nameBits(word)) filter[bit >>> 3] = filter[bit >>> 3]! | (1 << (bit & 7));
  }
  return { filter: filter.toString("base64"), escaped: /\\u(?:[\da-f]{4}|\{)/i.test(text), aliases: aliasPairs(text), namespaces: namespaceExports(text) };
}

/** False positives admit extra candidates. The filter cannot discard a present spelling. */
export function mightMention(spellings: CallerSpellings | undefined, names: Iterable<string>): boolean {
  if (!spellings || spellings.escaped) return true;
  const bytes = Buffer.from(spellings.filter, "base64");
  for (const name of names) {
    if (/[^\p{ID_Continue}$]/u.test(name)) return true;
    if (nameBits(name).every(bit => (bytes[bit >>> 3]! & (1 << (bit & 7))) !== 0)) return true;
  }
  return false;
}

/** Conservative spelling closure. Resolution still proves each edge. */
export function callerNames(analysis: Analysis, files: ReadonlySet<string>, targets: readonly string[],
  directUsers: (file: string) => Iterable<string>): Set<string> {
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
      if (!/\b(?:import|export)\b/.test(text)) continue;
      const source = parsed.get(file) ?? parse(file, text);
      parsed.set(file, source);
      for (const node of source.statements) {
        if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) ||
            !node.moduleSpecifier || !ts.isStringLiteralLike(node.moduleSpecifier)) continue;
        if (analysis.resolve(node.moduleSpecifier.text, ref.abs) !== provider) continue;
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause;
          if (clause?.name) names.add(clause.name.text);
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const item of clause.namedBindings.elements) {
              if (item.propertyName?.text === "default") names.add(item.name.text);
            }
          }
        } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const item of node.exportClause.elements) {
            if ((item.propertyName ?? item.name).text !== "default") continue;
            if (item.name.text === "default") defaultFiles.add(file);
            else names.add(item.name.text);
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
  for (const file of files) {
    if (!checkpoint()) break;
    const spellings = analysis.facts.get(file)?.spellings;
    const pairs = spellings?.aliases ?? aliasPairs(sourceText(file));
    for (const [from, to] of pairs) add(from, to);
    for (const namespace of spellings?.namespaces ?? namespaceExports(sourceText(file))) names.add(namespace);
  }
  for (const name of names) for (const alias of aliases.get(name) ?? []) names.add(alias);
  if (defaultFiles.size) names.add("default");
  return names;
}

export function mentions(text: string, names: ReadonlySet<string>): boolean {
  if (/\\u(?:[\da-f]{4}|\{)/i.test(text)) return true;
  if (names.has("default") && /\.\s*default\b|\[\s*["']default["']/.test(text)) return true;
  for (const name of names) if (name !== "default" && text.includes(name)) return true;
  return false;
}

/** A forwarding-only module participates in resolution as a dependency, but has no call site. */
export function forwardingOnly(file: string, text: string): boolean {
  if (!/\bexport\b/.test(text)) return false;
  return parse(file, text).statements.every(node => ts.isExportDeclaration(node) ||
    ts.isEmptyStatement(node) ||
    ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression));
}
