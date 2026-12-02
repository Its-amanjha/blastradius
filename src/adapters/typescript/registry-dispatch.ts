import ts from "typescript";
import { constrainedCase, literalTokenReader } from "./dispatch-case.js";
import { unwrap, walk } from "./syntax.js";

interface DispatchGuard {
  argument: number;
  keys: Set<string>;
  expansionKeys: Set<string>;
  caseTokens: Map<string, string>;
  readTokens?: (literal: string) => string[];
}

function variable(checker: ts.TypeChecker, expr: ts.Expression): ts.VariableDeclaration | undefined {
  let symbol = checker.getSymbolAtLocation(unwrap(expr));
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol?.valueDeclaration;
  return decl && ts.isVariableDeclaration(decl) ? decl : undefined;
}

function constant(checker: ts.TypeChecker, expr: ts.Expression): ts.Expression | undefined {
  const decl = variable(checker, expr);
  if (decl?.initializer && ts.isVariableDeclarationList(decl.parent) &&
      decl.parent.flags & ts.NodeFlags.Const) return unwrap(decl.initializer);
}

function properties(expr: ts.Expression | undefined): Map<string, ts.Expression> | undefined {
  if (!expr || !ts.isObjectLiteralExpression(expr)) return;
  const result = new Map<string, ts.Expression>();
  for (const prop of expr.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ||
        prop.name.text.length !== 1 || result.has(prop.name.text)) return;
    result.set(prop.name.text, unwrap(prop.initializer));
  }
  return result;
}

function method(expr: ts.Expression, name: string): ts.CallExpression | undefined {
  expr = unwrap(expr);
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === name && !expr.questionDotToken && !expr.expression.questionDotToken) return expr;
}

function receiver(call: ts.CallExpression): ts.Expression {
  return (call.expression as ts.PropertyAccessExpression).expression;
}

function matchInput(checker: ts.TypeChecker, expr: ts.Expression): { input: ts.Expression; regex: string } | undefined {
  const call = method(expr, "match");
  const pattern = call?.arguments[0];
  if (!call || call.arguments.length !== 1 || !pattern) return;
  const regex = constant(checker, pattern) ?? unwrap(pattern);
  if (ts.isRegularExpressionLiteral(regex)) return { input: unwrap(receiver(call)), regex: regex.text };
}

function firstCharacter(expr: ts.Expression): ts.Identifier | undefined {
  expr = unwrap(expr);
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression) &&
      ts.isNumericLiteral(expr.argumentExpression) && expr.argumentExpression.text === "0") return expr.expression;
}

function same(checker: ts.TypeChecker, a: ts.Node, b: ts.Node): boolean {
  const symbol = checker.getSymbolAtLocation(a);
  return symbol !== undefined && symbol === checker.getSymbolAtLocation(b);
}

function formatInput(checker: ts.TypeChecker, expression: ts.Expression):
  { input: ts.Expression; expansionKeys: Set<string>; expansionTable?: ts.VariableDeclaration;
    readTokens?: (literal: string) => string[] } | undefined {
  const match = matchInput(checker, expression);
  if (!match) return;
  const { input } = match;
  const readTokens = literalTokenReader(match.regex);
  const join = method(input, "join");
  if (!join) return { input, expansionKeys: new Set(), readTokens };
  const separator = join.arguments[0];
  if (join.arguments.length !== 1 || !separator || !ts.isStringLiteral(separator) || separator.text !== "") return;
  const map = method(receiver(join), "map");
  const callback = map?.arguments[0];
  if (!map || map.arguments.length !== 1 || !callback || !ts.isArrowFunction(callback) ||
      callback.parameters.length !== 1 || !ts.isBlock(callback.body)) return;
  const part = callback.parameters[0]!.name;
  const [head, branch, fallback] = callback.body.statements;
  if (callback.body.statements.length !== 3 || !head || !ts.isVariableStatement(head) ||
      !branch || !ts.isIfStatement(branch) || branch.elseStatement ||
      !fallback || !ts.isReturnStatement(fallback) || !fallback.expression ||
      !same(checker, part, fallback.expression)) return;
  const key = head.declarationList.declarations[0];
  if (head.declarationList.declarations.length !== 1 || !key?.initializer ||
      !ts.isBinaryExpression(branch.expression) || branch.expression.operatorToken.kind !== ts.SyntaxKind.InKeyword ||
      !same(checker, key.name, branch.expression.left)) return;
  const token = firstCharacter(key.initializer);
  const expansionTable = variable(checker, branch.expression.right);
  const table = properties(constant(checker, branch.expression.right));
  const original = matchInput(checker, receiver(map));
  if (token && same(checker, token, part) && table && original && expansionTable) {
    const expansionKeys = new Set(table.keys());
    // A global substring scanner with a final single-character alternative
    // preserves the input outside expansion branches for single-line literals.
    const quoted = "''|'(''|[^'])+('|$)|./g";
    const letters = [...expansionKeys].filter(name => /^[A-Za-z]$/.test(name));
    const lossless = letters.length === 2 && letters.length === table.size && letters.some((key, i) => {
      const next = letters[1 - i];
      return original.regex === "/" + key + "+" + next + "+|" + key + "+|" + next + "+|" + quoted;
    });
    return { input: original.input, expansionKeys, expansionTable, readTokens: lossless ? readTokens : undefined };
  }
}

function writesExpression(expr: ts.Expression): boolean {
  for (let parent = expr.parent; ts.isExpression(parent); parent = parent.parent) {
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        expr.pos >= parent.left.pos && expr.end <= parent.left.end ||
        (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
        (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken) ||
        ts.isDeleteExpression(parent)) return true;
  }
  return false;
}

/** Detect in-project writes and escapes of a table, including a local import alias. */
export function readonlyTable(source: ts.SourceFile, name: string): boolean {
  const names = new Set([name]);
  walk(source, node => {
    if (ts.isImportSpecifier(node) && node.propertyName?.text === name) names.add(node.name.text);
  });
  let safe = true;
  walk(source, node => {
    if (!safe || !(ts.isIdentifier(node) || ts.isStringLiteralLike(node)) || !names.has(node.text)) return;
    const parent = node.parent;
    if (ts.isImportSpecifier(parent) || ts.isVariableDeclaration(parent) && parent.name === node ||
        ts.isExportSpecifier(parent) && !parent.propertyName ||
        ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword && parent.right === node) return;
    if ((ts.isElementAccessExpression(parent) || ts.isPropertyAccessExpression(parent)) &&
        parent.expression === node && !writesExpression(parent)) return;
    safe = false;
  });
  return safe;
}

function registryReferencesAreReads(checker: ts.TypeChecker, source: ts.SourceFile,
  registry: ts.VariableDeclaration, lookup: ts.Expression): boolean {
  let safe = true;
  walk(source, node => {
    if (!safe || !ts.isIdentifier(node) || node === lookup || variable(checker, node) !== registry) return;
    const parent = node.parent;
    if (!ts.isImportSpecifier(parent) && !ts.isImportClause(parent) && !ts.isExportSpecifier(parent)) safe = false;
  });
  return safe;
}

function inertInitializer(expr: ts.Expression): boolean {
  expr = unwrap(expr);
  return ts.isStringLiteralLike(expr) || ts.isNumericLiteral(expr) || expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword || expr.kind === ts.SyntaxKind.NullKeyword ||
    ts.isArrayLiteralExpression(expr) && expr.elements.every(inertInitializer);
}

export function hasInertConstruction(checker: ts.TypeChecker, construct: ts.NewExpression): boolean {
  if (construct.arguments?.length) return false;
  const seen = new Set<ts.Type>();
  function check(type: ts.Type): boolean {
    if (seen.has(type)) return true;
    seen.add(type);
    const declarations = type.getSymbol()?.declarations;
    if (!declarations?.length || !declarations.every(node =>
      (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
      !ts.getDecorators(node)?.length && node.members.every(member =>
        !ts.isConstructorDeclaration(member) && !ts.isClassStaticBlockDeclaration(member) &&
        (!ts.canHaveDecorators(member) || !ts.getDecorators(member)?.length) &&
        (!ts.isPropertyDeclaration(member) || !member.initializer || inertInitializer(member.initializer))))) return false;
    return (type.getBaseTypes() ?? []).every(check);
  }
  return check(checker.getTypeAtLocation(construct));
}

/** Read a registry indexed by the first character of each substring of a string parameter. */
export function registryDispatch(checker: ts.TypeChecker, fn: ts.FunctionDeclaration,
  relevantClass: (construct: ts.NewExpression) => boolean | undefined,
  isolatedRegistry: (registry: ts.VariableDeclaration) => boolean,
  stableExpansion: (table: ts.VariableDeclaration) => boolean,
  change?: { isMethod: (method: ts.MethodDeclaration) => boolean; hunks: readonly [number, number][];
    previous: ts.MethodDeclaration; oldHunks: readonly [number, number][] }): DispatchGuard | undefined {
  if (!fn.body) return;
  let guard: DispatchGuard | undefined;
  let count = 0;
  walk(fn.body, node => {
    if (!ts.isForOfStatement(node) || !ts.isVariableDeclarationList(node.initializer) ||
        node.initializer.declarations.length !== 1) return;
    if (node.awaitModifier || !ts.isBlock(node.statement)) return;
    const token = node.initializer.declarations[0]!.name;
    const collectionDeclaration = variable(checker, node.expression);
    const collection = constant(checker, node.expression);
    if (!collectionDeclaration || !collection) return;
    let collectionEscapes = false;
    walk(fn.body!, use => {
      if (ts.isIdentifier(use) && use !== collectionDeclaration.name && use !== node.expression &&
          same(checker, use, collectionDeclaration.name)) collectionEscapes = true;
    });
    if (collectionEscapes) return;
    const format = formatInput(checker, collection);
    const argument = format ? fn.parameters.findIndex(param => same(checker, param.name, format.input)) : -1;
    if (!format || argument < 0 || fn.parameters[argument]!.type?.kind !== ts.SyntaxKind.StringKeyword ||
        format.expansionTable && !stableExpansion(format.expansionTable)) return;
    walk(node.statement, access => {
      if (!ts.isElementAccessExpression(access) || !ts.isVariableDeclaration(access.parent) ||
          access.parent.initializer !== access || !ts.isVariableStatement(access.parent.parent.parent) ||
          access.parent.parent.parent.parent !== node.statement) return;
      const key = constant(checker, access.argumentExpression);
      const character = key && firstCharacter(key);
      if (!character || !same(checker, character, token)) return;
      const registry = variable(checker, access.expression);
      const entries = properties(constant(checker, access.expression));
      if (!registry || !entries || !isolatedRegistry(registry)) return;
      const registrySource = registry.getSourceFile();
      if (!registrySource.statements.every(stmt => ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) ||
          ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1 &&
          stmt.declarationList.declarations[0] === registry)) return;
      if (!registryReferencesAreReads(checker, fn.getSourceFile(), registry, access.expression)) return;
      const keys = new Set<string>();
      const caseTokens = new Map<string, string>();
      for (const [name, expr] of entries) {
        const relevant = ts.isNewExpression(expr) ? relevantClass(expr) : undefined;
        if (relevant === undefined) return;
        if (relevant && ts.isNewExpression(expr)) {
          keys.add(name);
          if (change && format.readTokens) {
            const tokenCase = constrainedCase(checker, fn, access.parent, node, token,
              checker.getTypeAtLocation(expr), change.isMethod, change.hunks, change.previous, change.oldHunks);
            if (tokenCase !== undefined && tokenCase.startsWith(name)) caseTokens.set(name, tokenCase);
          }
        }
      }
      if (!keys.size) return;
      let safe = true;
      walk(fn.body!, child => {
        if (!safe || !ts.isIdentifier(child)) return;
        const formatParameter = same(checker, child, fn.parameters[argument]!.name);
        // Each iteration rebinds the token. A later assignment cannot change
        // the key of the direct lookup that already ran in this iteration.
        if (!formatParameter && (!same(checker, child, token) || child.pos >= access.end)) return;
        if (writesExpression(child)) safe = false;
      });
      if (!safe) return;
      count++;
      guard = { argument, keys, expansionKeys: format.expansionKeys, caseTokens, readTokens: format.readTokens };
    });
  });
  return count === 1 ? guard : undefined;
}

export function excludesDispatch(guard: DispatchGuard, call: ts.CallExpression): boolean {
  if (call.arguments.some(ts.isSpreadElement)) return false;
  const arg = call.arguments[guard.argument];
  if (!arg) return false;
  const literal = unwrap(arg);
  if (!ts.isStringLiteralLike(literal) || [...guard.expansionKeys].some(key => literal.text.includes(key))) return false;
  const matches = [...guard.keys].filter(key => literal.text.includes(key));
  if (!matches.length) return true;
  if (!guard.readTokens || !matches.every(key => guard.caseTokens.has(key)) || /[\r\n\u2028\u2029]/.test(literal.text)) return false;
  const tokens = new Set(guard.readTokens(literal.text));
  return !matches.some(key => tokens.has(guard.caseTokens.get(key)!));
}
