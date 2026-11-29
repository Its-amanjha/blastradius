import ts from "typescript";
import path from "node:path";
import type { GraphNode } from "../../core/model.js";

export const language = "typescript";
export const claims = (file: string): boolean =>
  /\.[cm]?[jt]s$|\.[jt]sx$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file);
export const isTestFile = (file: string): boolean =>
  /(?:^|\/)(?:__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file);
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
  private readonly byAst = new Map<ts.Node, Decl | undefined>();

  constructor(readonly source: ts.SourceFile, readonly file: string) {}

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
    this.byAst.set(ast, decl);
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
    } else if (ts.isVariableDeclaration(ast) && ts.isIdentifier(ast.name) && ast.initializer) {
      const init = unwrap(ast.initializer);
      if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) return undefined;
      kind = "function";
      name = ast.name.text;
      stop = init.body.getStart(source);
      if (ts.isVariableStatement(ast.parent.parent)) startNode = ast.parent.parent;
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
    const flags = ts.canHaveModifiers(startNode) ? ts.getCombinedModifierFlags(startNode as ts.Declaration) : 0;
    const parent = this.enclosing(ast.parent);
    const qualified = parent ? parent.node.id.slice(file.length + 1) + "." + name : name;
    const header = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard,
      source.text.slice(startNode.getStart(source), stop));
    const tokens: string[] = [];
    for (let token = header.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = header.scan()) {
      tokens.push(header.getTokenText());
    }
    return {
      ast,
      header: tokens.join(" "),
      node: { id: file + "#" + qualified, name, kind, file, language, granularity: "symbol",
        line: lineOf(source, startNode.getStart(source)), endLine: lineOf(source, ast.end),
        exported: !!(flags & ts.ModifierFlags.Export) || ts.isExportAssignment(ast) ||
          (kind === "method" && !!parent?.node.exported && !(flags & ts.ModifierFlags.Private)),
        isTest: isTestFile(file) },
    };
  }
}
