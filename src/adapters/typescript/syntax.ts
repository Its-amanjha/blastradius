import ts from "typescript";
import path from "node:path";
import type { GraphNode } from "../../core/model.js";

import { isTestFile, language } from "./files.js";
export { claims, isTestFile, language } from "./files.js";

export const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
export const lineOf = (source: ts.SourceFile, position: number): number =>
  source.getLineAndCharacterOfPosition(position).line + 1;

export function relativeFile(root: string, file: string): string | undefined {
  const rel = path.relative(root, file).split(path.sep).join("/");
  if (rel && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel) &&
    !rel.split("/").includes("node_modules")) return rel;
  return undefined;
}

export function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
    node = node.expression;
  }
  return node;
}

export function fileNode(file: string): GraphNode {
  const test = isTestFile(file);
  return { id: file, file, name: path.posix.basename(file), line: 1, language,
    kind: test ? "test" : "file", isTest: test, granularity: "file" };
}

export function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

interface Decl {
  ast: ts.Node;
  node: GraphNode;
  header: string;
}

function syntaxName(node: ts.Node, source: ts.SourceFile): string {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)
    ? node.text : node.getText(source);
}

export class Declarations {
  private readonly byAst = new Map<ts.Node, Decl>();

  constructor(readonly source: ts.SourceFile, readonly file: string, private readonly signatures = true) {}

  all(): Decl[] {
    const found: Decl[] = [];
    walk(this.source, node => {
      const decl = this.get(node);
      if (decl) found.push(decl);
    });
    return found;
  }

  enclosing(node: ts.Node): Decl | undefined {
    for (let cursor: ts.Node | undefined = node; cursor && cursor !== this.source; cursor = cursor.parent) {
      const decl = this.get(cursor);
      if (decl) return decl;
    }
    return undefined;
  }

  get(ast: ts.Node): Decl | undefined {
    if (this.byAst.has(ast)) return this.byAst.get(ast);
    const decl = this.extract(ast);
    if (decl) this.byAst.set(ast, decl);
    return decl;
  }

  private extract(ast: ts.Node): Decl | undefined {
    const { source, file } = this;
    let kind: GraphNode["kind"];
    let name: string;
    let stop = ast.end;
    let startNode = ast;
    if (ts.isFunctionDeclaration(ast) || ts.isClassDeclaration(ast) || ts.isClassExpression(ast) ||
      ts.isMethodDeclaration(ast) || ts.isMethodSignature(ast) || ts.isGetAccessorDeclaration(ast) ||
      ts.isSetAccessorDeclaration(ast) || ts.isConstructorDeclaration(ast) ||
      ts.isInterfaceDeclaration(ast) || ts.isTypeAliasDeclaration(ast)) {
      name = ast.name ? syntaxName(ast.name, source) : ts.isConstructorDeclaration(ast) ? "constructor" : "default";
      if (ts.isFunctionDeclaration(ast)) kind = "function";
      else if (ts.isClassDeclaration(ast) || ts.isClassExpression(ast)) {
        kind = "class";
        stop = ast.members.pos;
      } else if (ts.isInterfaceDeclaration(ast)) {
        kind = "interface";
      } else if (ts.isTypeAliasDeclaration(ast)) {
        kind = "type";
      } else {
        kind = "method";
      }
      if ("body" in ast && ast.body) stop = ast.body.getStart(source);
    } else if (ts.isVariableDeclaration(ast) && ts.isIdentifier(ast.name)) {
      const init = ast.initializer && unwrap(ast.initializer);
      const statement = ast.parent.parent;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        kind = "function";
        stop = init.body.getStart(source);
      } else if (ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent) &&
        (statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
          init && ts.isCallExpression(init) &&
          source.statements.some(item => ts.isExportAssignment(item) && ts.isIdentifier(item.expression) &&
            ts.isIdentifier(ast.name) && item.expression.text === ast.name.text))) {
        kind = "variable";
        stop = ast.initializer ? (ast.type ?? ast.name).end : ast.end;
      } else return undefined;
      name = ast.name.text;
      if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) startNode = statement;
    } else if (ts.isExportAssignment(ast) && !ast.isExportEquals &&
      (ts.isArrowFunction(unwrap(ast.expression)) || ts.isFunctionExpression(unwrap(ast.expression)))) {
      kind = "function";
      name = "default";
      stop = (unwrap(ast.expression) as ts.ArrowFunction | ts.FunctionExpression).body.getStart(source);
    } else {
      return undefined;
    }

    if (kind === "function") {
      if (/^use[A-Z]/.test(name)) kind = "hook";
      else if (/^[A-Z]/.test(name) && /\.[jt]sx$/i.test(file)) kind = "component";
    }
    const modifierNode = ts.isVariableDeclaration(ast) && ts.isVariableStatement(ast.parent.parent)
      ? ast.parent.parent : startNode;
    const flags = ts.canHaveModifiers(modifierNode) ? ts.getCombinedModifierFlags(modifierNode as ts.Declaration) : 0;
    const parent = this.enclosing(ast.parent);
    const qualified = parent ? parent.node.id.slice(file.length + 1) + "." + name : name;
    let header = "";
    if (this.signatures) {
      const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard,
        source.text.slice(startNode.getStart(source), stop));
      const tokens: string[] = [];
      for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
        tokens.push(scanner.getTokenText());
      }
      header = tokens.join(" ");
    }
    return {
      ast,
      header,
      node: { id: file + "#" + qualified, name, kind, file, language, granularity: "symbol",
        line: lineOf(source, startNode.getStart(source)), endLine: lineOf(source, ast.end),
        exported: !!(flags & ts.ModifierFlags.Export) || ts.isExportAssignment(ast) ||
          (kind === "method" && !!parent?.node.exported && !(flags & ts.ModifierFlags.Private)),
        isTest: isTestFile(file) },
    };
  }
}
