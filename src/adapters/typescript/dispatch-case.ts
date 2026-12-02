import ts from "typescript";
import { unwrap, walk } from "./syntax.js";

function property(type: ts.Type, checker: ts.TypeChecker, name: string): ts.Declaration | undefined {
  return checker.getPropertyOfType(type, name)?.valueDeclaration;
}
function same(checker: ts.TypeChecker, node: ts.Node, binding: ts.Node): boolean {
  const symbol = checker.getSymbolAtLocation(node);
  return symbol !== undefined && symbol === checker.getSymbolAtLocation(binding);
}

/** The supported scanner groups repeated word characters and optionally quotes and ordinals. */
export function literalTokenReader(regex: string): ((literal: string) => string[]) | undefined {
  const plain = String.raw`(\w)\1*|./g`;
  const quoted = String.raw`(\w)\1*|''|'(''|[^'])+('|$)|./g`;
  const suffix = regex.endsWith(quoted) ? quoted : regex.endsWith(plain) ? plain : undefined;
  if (!suffix) return;
  const prefix = regex.slice(0, -suffix.length);
  const ordinals = prefix === "/" ? "" : /^\/\[([A-Za-z]+)\]o\|$/.exec(prefix)?.[1];
  if (ordinals === undefined) return;
  return literal => {
    const reader = suffix === quoted ? /(\w)\1*|''|'(''|[^'])+('|$)|./y : /(\w)\1*|./y;
    const tokens: string[] = [];
    for (let i = 0; i < literal.length;) {
      if (literal[i + 1] === "o" && ordinals.includes(literal[i]!)) {
        tokens.push(literal.slice(i, i + 2));
        i += 2;
        continue;
      }
      reader.lastIndex = i;
      const token = reader.exec(literal)?.[0];
      if (token) tokens.push(token);
      i += token?.length ?? 1;
    }
    return tokens;
  };
}

function assigned(node: ts.Identifier): boolean {
  let parent: ts.Node = node.parent;
  for (; ts.isExpression(parent); parent = parent.parent) {
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment && node.end <= parent.left.end ||
        (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
        (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) return true;
  }
  return (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) &&
    node.pos >= parent.initializer.pos && node.end <= parent.initializer.end;
}

function changedCase(checker: ts.TypeChecker, method: ts.MethodDeclaration, index: number,
  hunks: readonly [number, number][], lexical = false): string | undefined {
  const parameter = method.parameters[index]?.name;
  if (!method.body || !parameter || !ts.isIdentifier(parameter) || !hunks.length) return;
  const refers = (node: ts.Node) => lexical ? ts.isIdentifier(node) && node.text === parameter.text : same(checker, node, parameter);
  const owner = method.parent;
  if (!ts.isClassDeclaration(owner) || !owner.name) return;
  const className = owner.name.text;
  if (!method.getSourceFile().statements.every(stmt => stmt === owner || ts.isImportDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt))) return;
  let indirect = false;
  walk(method.body, node => {
    if (node.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(node) &&
        (node.text === className || refers(node) && assigned(node))) indirect = true;
  });
  if (indirect) return;
  const source = method.getSourceFile();
  const line = (pos: number) => source.getLineAndCharacterOfPosition(pos).line + 1;
  for (const statement of method.body.statements) {
    if (!ts.isSwitchStatement(statement) || !refers(statement.expression)) continue;
    const clauses = statement.caseBlock.clauses;
    for (const [i, clause] of clauses.entries()) {
      const first = clause.statements[0];
      const last = clause.statements.at(-1);
      if (!ts.isCaseClause(clause) || !ts.isStringLiteralLike(clause.expression) || !first || !last) continue;
      const firstPos = first.getStart(source);
      const firstLine = line(firstPos);
      const lastLine = line(last.end);
      const offsets = source.getLineStarts();
      const prefix = source.text.slice(offsets[firstLine - 1], firstPos);
      const suffix = source.text.slice(last.end, offsets[lastLine] ?? source.text.length);
      if (!hunks.every(([start, end]) => firstLine <= start && end <= lastLine &&
        start > line(clause.getStart(source)) && (start !== firstLine || !prefix.trim()) &&
        (end !== lastLine || !suffix.trim() || suffix.trimStart().startsWith("//")))) continue;
      const previous = clauses[i - 1]?.statements.at(-1);
      if (i && (!previous || !ts.isReturnStatement(previous) && !ts.isThrowStatement(previous) &&
          !(ts.isBreakStatement(previous) && !previous.label))) continue;
      return clause.expression.text;
    }
  }
}

function plainField(type: ts.Type, checker: ts.TypeChecker, name: string): boolean {
  const decl = property(type, checker, name);
  return !!decl && ts.isPropertyDeclaration(decl);
}

function selectedCall(checker: ts.TypeChecker, fn: ts.FunctionDeclaration, selected: ts.VariableDeclaration,
  type: ts.Type): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  let safe = true;
  walk(fn.body!, node => {
    if (!safe || !ts.isIdentifier(node) || node === selected.name || !same(checker, node, selected.name)) return;
    const parent = node.parent;
    if (ts.isIfStatement(parent) && parent.expression === node) return;
    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isObjectBindingPattern(parent.name) &&
        parent.name.elements.every(entry => {
          const name = entry.propertyName ?? entry.name;
          return !entry.dotDotDotToken && !entry.initializer && ts.isIdentifier(name) && plainField(type, checker, name.text);
        })) return;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node && !assigned(node)) {
      const callee = parent.parent;
      if (ts.isCallExpression(callee) && callee.expression === parent && !found) {
        found = callee;
        return;
      }
      if (plainField(type, checker, parent.name.text)) return;
    }
    safe = false;
  });
  return safe ? found : undefined;
}

/** Check direct dispatch, or one wrapper that forwards the token unchanged. */
export function constrainedCase(checker: ts.TypeChecker, fn: ts.FunctionDeclaration, selected: ts.VariableDeclaration,
  loop: ts.ForOfStatement, token: ts.BindingName, type: ts.Type, isChanged: (method: ts.MethodDeclaration) => boolean,
  hunks: readonly [number, number][], previous: ts.MethodDeclaration, oldHunks: readonly [number, number][]): string | undefined {
  const call = selectedCall(checker, fn, selected, type);
  if (!call || !ts.isPropertyAccessExpression(call.expression) || call.arguments.some(ts.isSpreadElement)) return;
  // The selected method must run within the current iteration rather than a callback.
  let scope: ts.Node = call;
  while (scope !== loop) {
    scope = scope.parent;
    if (!scope || ts.isFunctionLike(scope) || ts.isIterationStatement(scope, false) && scope !== loop) return;
  }
  let safe = true;
  walk(loop.statement, node => {
    if (node.pos < call.end && ts.isIdentifier(node) && same(checker, node, token) && assigned(node)) safe = false;
  });
  if (!safe) return;
  const parameter = call.arguments.findIndex(arg => same(checker, unwrap(arg), token));
  const entry = property(type, checker, call.expression.name.text);
  if (parameter < 0 || !entry || !ts.isMethodDeclaration(entry) || !entry.body) return;
  const inBoth = (method: ts.MethodDeclaration, index: number) => {
    const current = changedCase(checker, method, index, hunks);
    return current !== undefined && current === changedCase(checker, previous, index, oldHunks, true) ? current : undefined;
  };
  if (isChanged(entry)) return inBoth(entry, parameter);

  const forwarded = entry.parameters[parameter]?.name;
  if (!forwarded || !ts.isIdentifier(forwarded)) return;
  let constraint: string | undefined;
  const referenced = new Set<ts.MethodDeclaration>();
  walk(entry.body, node => {
    if (!safe) return;
    if (ts.isIdentifier(node) && same(checker, node, forwarded) && assigned(node)) safe = false;
    if (node.kind !== ts.SyntaxKind.ThisKeyword) return;
    const access = node.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== node) { safe = false; return; }
    const member = property(type, checker, access.name.text);
    if (member && ts.isPropertyDeclaration(member)) return;
    if (!member || !ts.isMethodDeclaration(member) || !member.body) { safe = false; return; }
    if (!isChanged(member)) {
      referenced.add(member);
      return;
    }
    const inner = access.parent;
    if (constraint !== undefined || !ts.isCallExpression(inner) || inner.expression !== access ||
        inner.arguments.some(ts.isSpreadElement)) { safe = false; return; }
    const index = inner.arguments.findIndex(arg => same(checker, unwrap(arg), forwarded));
    constraint = inBoth(member, index);
    if (constraint === undefined) safe = false;
  });
  // A separate method retained as a callback cannot supply a second receiver path.
  for (const member of referenced) walk(member.body!, node => {
    if (node.kind === ts.SyntaxKind.ThisKeyword) safe = false;
  });
  return safe ? constraint : undefined;
}
