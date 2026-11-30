import path from "node:path";
import ts from "typescript";
import type { Analysis } from "./modules.js";
import { parse } from "./syntax.js";

interface Branch {
  file: string;
  names: Set<string>;
  start: number;
  end: number;
}

export interface BarrelProjection {
  text: string;
  requested: Set<string>;
  branches: Branch[];
  excluded: Set<string>;
}

export class ProjectionMismatch extends Error {}

function namespaceMembers(binding: ts.Identifier): string[] | undefined {
  const names = new Set<string>();
  const visit = (node: ts.Node): true | undefined => {
    if (node !== binding && ts.isIdentifier(node) && node.text === binding.text) {
      const use = node.parent;
      if (ts.isPropertyAccessExpression(use) && use.expression === node) names.add(use.name.text);
      else if (ts.isElementAccessExpression(use) && use.expression === node && ts.isStringLiteralLike(use.argumentExpression)) {
        names.add(use.argumentExpression.text);
      } else if (ts.isQualifiedName(use) && use.left === node) names.add(use.right.text);
      else return true;
    }
    return ts.forEachChild(node, visit);
  };
  return !visit(binding.getSourceFile()) && names.size ? [...names] : undefined;
}

export function requestedExports(literal: ts.StringLiteralLike): string[] | undefined {
  const parent = literal.parent;
  if (!parent) return undefined;
  if (ts.isImportDeclaration(parent) && parent.importClause && !parent.importClause.name) {
    const bindings = parent.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) return bindings.elements.map(item => (item.propertyName ?? item.name).text);
    if (bindings && ts.isNamespaceImport(bindings)) return namespaceMembers(bindings.name);
  }
  if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "require" &&
    ts.isVariableDeclaration(parent.parent)) {
    if (ts.isIdentifier(parent.parent.name)) return namespaceMembers(parent.parent.name);
    if (!ts.isObjectBindingPattern(parent.parent.name)) return;
    const names: string[] = [];
    for (const item of parent.parent.name.elements) {
      const name = item.propertyName ?? item.name;
      if (item.dotDotDotToken || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) return;
      names.push(name.text);
    }
    return names;
  }
}

export class BarrelPlanner {
  private readonly knownExports = new Map<string, Set<string> | undefined>();
  private readonly safe = new Map<string, boolean>();

  constructor(private readonly analysis: Analysis) {}

  project(inputs: ReadonlySet<string>): Map<string, BarrelProjection> {
    const demands = new Map<string, Set<string>>();
    const { analysis } = this;
    for (const file of inputs) {
      const ref = analysis.files.get(file);
      const facts = analysis.facts.get(file);
      if (!ref || !facts?.imports.length || !analysis.dependencies.get(file)?.some(target =>
        (analysis.dependencies.get(target)?.length ?? 0) >= 64)) continue;
      const text = analysis.host.readFile(ref.abs);
      if (!text) continue;
      const source = parse(file, text);
      // Only explicit static bindings can justify removing other branches.
      for (const stmt of source.statements) {
        const literals = ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier) ?
          [stmt.moduleSpecifier] : ts.isVariableStatement(stmt) ? stmt.declarationList.declarations.flatMap(decl =>
            decl.initializer && ts.isCallExpression(decl.initializer) &&
            decl.initializer.arguments[0] && ts.isStringLiteralLike(decl.initializer.arguments[0])
              ? [decl.initializer.arguments[0]] : []) : [];
        for (const literal of literals) {
          const names = requestedExports(literal);
          if (!names?.length) continue;
          const target = analysis.resolve(literal.text, ref.abs, ts.isCallExpression(literal.parent));
          if (!target || inputs.has(target) || (analysis.dependencies.get(target)?.length ?? 0) < 64) continue;
          const demand = demands.get(target) ?? new Set<string>();
          for (const name of names) demand.add(name);
          demands.set(target, demand);
        }
      }
    }
    const projected = new Map<string, BarrelProjection>();
    for (const [file, requested] of demands) {
      const result = this.slice(file, requested);
      if (result) projected.set(this.fsKey(path.join(analysis.ctx.root, file)), result);
    }
    return projected;
  }

  fsKey(file: string): string {
    const absolute = path.resolve(file);
    return ts.sys.useCaseSensitiveFileNames ? absolute : absolute.toLowerCase();
  }

  private slice(file: string, requested: Set<string>): BarrelProjection | undefined {
    const { analysis } = this;
    const ref = analysis.files.get(file);
    const text = ref && analysis.host.readFile(ref.abs);
    if (!ref || !text) return;
    const source = parse(file, text);
    const branches: Branch[] = [];
    const namesSeen = new Set<string>();
    const duplicateNames = new Set<string>();
    for (const stmt of source.statements) {
      if (!ts.isExportDeclaration(stmt) || stmt.exportClause || !stmt.moduleSpecifier ||
        !ts.isStringLiteralLike(stmt.moduleSpecifier)) return;
      const target = analysis.resolve(stmt.moduleSpecifier.text, ref.abs);
      if (!target) return;
      if (stmt.isTypeOnly) continue;
      const names = this.exportsOf(target);
      if (!names) return;
      for (const name of names) {
        if (namesSeen.has(name)) duplicateNames.add(name);
        namesSeen.add(name);
      }
      branches.push({ file: target, names, start: stmt.getStart(source), end: stmt.end });
    }
    // Keep every provider of a conflicting export so TypeScript still
    // resolves it exactly as it would in the original barrel.
    const omitted = branches.filter(branch => ![...branch.names].some(name => requested.has(name) || duplicateNames.has(name))
      && this.safeBranch(branch.file));
    if (!omitted.length) return;
    let offset = 0;
    const pieces: string[] = [];
    for (const branch of omitted) {
      pieces.push(text.slice(offset, branch.start), text.slice(branch.start, branch.end).replace(/[^\r\n]/g, " "));
      offset = branch.end;
    }
    pieces.push(text.slice(offset));
    return { text: pieces.join(""), requested, branches: omitted, excluded: new Set(omitted.map(branch => branch.file)) };
  }

  private exportsOf(file: string): Set<string> | undefined {
    if (!this.knownExports.has(file)) this.knownExports.set(file, this.inspectExports(file));
    return this.knownExports.get(file);
  }

  private inspectExports(file: string): Set<string> | undefined {
    const { analysis } = this;
    const ref = analysis.files.get(file);
    const text = ref && analysis.host.readFile(ref.abs);
    if (!text) return;
    const source = parse(file, text);
    const names = new Set<string>();
    for (const stmt of source.statements) {
      if (ts.isExportDeclaration(stmt)) {
        if (!stmt.exportClause) return; // An indirect star needs compiler export resolution.
        if (ts.isNamespaceExport(stmt.exportClause)) names.add(stmt.exportClause.name.text);
        else for (const binding of stmt.exportClause.elements) names.add(binding.name.text);
        continue;
      }
      if (ts.isExportAssignment(stmt)) {
        if (stmt.isExportEquals) return;
        continue;
      }
      if (!ts.canHaveModifiers(stmt) || !(ts.getCombinedModifierFlags(stmt as ts.Declaration) & ts.ModifierFlags.Export) ||
        ts.getCombinedModifierFlags(stmt as ts.Declaration) & ts.ModifierFlags.Default) continue;
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) return;
          names.add(decl.name.text);
        }
      } else {
        const name = (stmt as ts.NamedDeclaration).name;
        if (!name || !ts.isIdentifier(name)) return;
        names.add(name.text);
      }
    }
    names.delete("default");
    return names;
  }

  // Do not prune any branch that can contribute an ambient binding. External
  // or otherwise unverifiable dependencies keep the complete original barrel.
  private safeBranch(file: string): boolean {
    const cached = this.safe.get(file);
    if (cached !== undefined) return cached;
    const { analysis } = this;
    const seen = new Set([file]);
    for (const member of seen) {
      const ref = analysis.files.get(member);
      const facts = analysis.facts.get(member);
      if (!ref || !facts || facts.script || facts.augmentation) {
        this.safe.set(file, false);
        return false;
      }
      for (const item of facts.imports) {
        const target = analysis.resolve(item.specifier, ref.abs, item.requireMode);
        if (!target || !analysis.files.has(target)) {
          this.safe.set(file, false);
          return false;
        }
        seen.add(target);
      }
    }
    this.safe.set(file, true);
    return true;
  }
}
