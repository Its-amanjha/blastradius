// Deterministic mutation generation.
// TypeScript uses the compiler API. Python and Go use masked-line scanners;
// their limits are documented in scripts/measure/README.md.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { seededOrder } from "./rng.mjs";

const RELATIONAL = {
  "<": "<=", "<=": "<", ">": ">=", ">=": ">",
  "==": "!=", "!=": "==", "===": "!==", "!==": "===",
};
const ARITHMETIC = { "+": "-", "-": "+", "*": "/", "/": "*" };

function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function pushCandidate(out, seen, candidate) {
  const key = `${candidate.file}:${candidate.start}:${candidate.operator}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push(candidate);
}

function makeCandidate(file, text, starts, line, operator, symbol, start, end, replacement) {
  return {
    file,
    line,
    operator,
    symbol,
    start,
    end,
    replacement,
    original: text.slice(start, end),
    lineStart: starts[line - 1],
  };
}

export function candidateDiff(candidate, originalText) {
  const lines = originalText.split(/\r?\n/);
  const before = lines[candidate.line - 1] || "";
  const from = candidate.start - candidate.lineStart;
  const to = candidate.end - candidate.lineStart;
  const after = before.slice(0, from) + candidate.replacement + before.slice(to);
  return `-${before}\n+${after}`;
}

// ---------------------------------------------------------------- TypeScript

function enclosingFunction(node, sourceFile) {
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      if (cur.name && ts.isIdentifier(cur.name)) return { node: cur, name: cur.name.text };
      const parent = cur.parent;
      if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        return { node: cur, name: parent.name.text };
      }
      return { node: cur, name: "(anonymous)" };
    }
    cur = cur.parent;
  }
  return null;
}

function typeScriptCandidates(file, text) {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const starts = lineStartsOf(text);
  const out = [];
  const seen = new Set();

  function add(node, operator, replacement, symbolInfo) {
    const start = node.getStart(sourceFile);
    const end = node.end;
    if (start < 0 || end <= start) return;
    pushCandidate(
      out,
      seen,
      makeCandidate(file, text, starts, lineOf(starts, start), operator, symbolInfo.name, start, end, replacement),
    );
  }

  function visit(node) {
    const fn = enclosingFunction(node, sourceFile);
    if (fn) {
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken;
        const textOp = op.getText(sourceFile);
        const flip = RELATIONAL[textOp] || ARITHMETIC[textOp];
        if (flip) {
          const start = op.getStart(sourceFile);
          const end = op.end;
          pushCandidate(
            out,
            seen,
            makeCandidate(file, text, starts, lineOf(starts, start), ARITHMETIC[textOp] ? "arithmetic-swap" : "relational-flip", fn.name, start, end, flip),
          );
        }
      } else if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
        add(node, "boolean-literal-flip", node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true", fn);
      } else if (ts.isReturnStatement(node) && node.expression) {
        add(node.expression, "return-constant", "0", fn);
      } else if (ts.isIfStatement(node) && node.expression) {
        const original = text.slice(node.expression.getStart(sourceFile), node.expression.end);
        add(node.expression, "condition-negation", `!(${original})`, fn);
      } else if (ts.isExpressionStatement(node)) {
        add(node, "remove-statement", "", fn);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return out;
}

// ------------------------------------------------------------- masked lines

/** Replace string/comment contents with spaces so regexes only see code. */
function maskLine(line, state) {
  const chars = line.split("");
  let quote = state.quote || null;
  let triple = state.triple || null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    const next = line[i + 1];
    if (triple) {
      chars[i] = " ";
      if (c === triple && next === triple && !escaped) {
        chars[i + 1] = " ";
        i += 1;
        triple = null;
      }
      escaped = false;
      continue;
    }
    if (quote) {
      chars[i] = " ";
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "#") {
      for (let j = i; j < line.length; j += 1) chars[j] = " ";
      break;
    }
    if (c === "'" || c === '"') {
      if (next === c && line[i + 2] === c) {
        chars[i] = chars[i + 1] = chars[i + 2] = " ";
        triple = c;
        i += 2;
      } else {
        chars[i] = " ";
        quote = c;
      }
      continue;
    }
  }
  state.quote = quote;
  state.triple = triple;
  return chars.join("");
}

function maskGoLine(line, state) {
  const chars = line.split("");
  let quote = state.quote || null;
  let raw = state.raw || false;
  let lineComment = state.lineComment || false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    const next = line[i + 1];
    if (lineComment) {
      chars[i] = " ";
      continue;
    }
    if (raw) {
      chars[i] = " ";
      if (c === "`") raw = false;
      continue;
    }
    if (quote) {
      chars[i] = " ";
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && next === "/") {
      chars[i] = chars[i + 1] = " ";
      lineComment = true;
      i += 1;
      continue;
    }
    if (c === "`") {
      chars[i] = " ";
      raw = true;
      continue;
    }
    if (c === '"' || c === "'") {
      chars[i] = " ";
      quote = c;
    }
  }
  state.quote = quote;
  state.raw = raw;
  state.lineComment = false;
  return chars.join("");
}

function firstOp(masked, pattern) {
  const m = pattern.exec(masked);
  if (!m) return null;
  return { text: m[0], index: m.index, length: m[0].length };
}

// ------------------------------------------------------------------- Python

function pythonCandidates(file, text) {
  const starts = lineStartsOf(text);
  const lines = text.split(/\r?\n/);
  const out = [];
  const seen = new Set();
  const state = {};
  const functionStack = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const indent = (line.match(/^\s*/) || [""])[0].length;
    while (functionStack.length && indent <= functionStack[functionStack.length - 1].indent) functionStack.pop();
    const masked = maskLine(line, state);
    const trimmed = masked.trim();
    if (!trimmed) continue;
    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(trimmed);
    if (defMatch) {
      functionStack.push({ indent, name: defMatch[1], inSignature: !/:\s*$/.test(trimmed) });
      continue;
    }
    if (!functionStack.length) continue;
    const top = functionStack[functionStack.length - 1];
    if (top.inSignature) {
      if (/:\s*$/.test(trimmed)) top.inSignature = false;
      continue;
    }
    const symbol = top.name;
    const base = i === 0 ? 0 : starts[i];
    const add = (operator, relStart, relEnd, replacement) =>
      pushCandidate(
        out,
        seen,
        makeCandidate(file, text, starts, i + 1, operator, symbol, base + relStart, base + relEnd, replacement),
      );

    const rel = firstOp(masked, /<=|>=|==|!=|<|>/);
    if (rel && !(rel.text === ">" && masked[rel.index - 1] === "-")) {
      add("relational-flip", rel.index, rel.index + rel.length, RELATIONAL[rel.text]);
    }
    const arith = firstOp(masked, /(?<!\*)\*(?!\*)|(?<!\/)\/(?!\/)|\+|-/);
    if (arith && !(arith.text === "-" && masked[arith.index - 1] === ">")) {
      add("arithmetic-swap", arith.index, arith.index + arith.length, ARITHMETIC[arith.text]);
    }
    const bool = firstOp(masked, /\b(?:True|False)\b/);
    if (bool) add("boolean-literal-flip", bool.index, bool.index + bool.length, bool.text === "True" ? "False" : "True");

    const ret = /^(\s*return\s+)(.*?)(\s*)$/.exec(masked);
    if (ret) {
      const start = ret[1].length;
      const end = ret[1].length + ret[2].length;
      if (end > start) add("return-constant", start, end, "None");
    }
    const iff = /^(\s*if\s+)(.*?)(:\s*)$/.exec(masked);
    if (iff) {
      const start = iff[1].length;
      const end = start + iff[2].length;
      const expr = line.slice(start, end).trim();
      if (expr) add("condition-negation", start, end, `not (${expr})`);
    }
    if (/^[A-Za-z_][\w.]*\([^)]*\)\s*$/.test(trimmed)) {
      add("remove-statement", line.length - line.trimEnd().length, line.trimEnd().length, "pass");
    }
  }
  return out;
}

// ----------------------------------------------------------------------- Go

function goSignature(signature) {
  const match = /^\s*func\b\s*(?:\([^)]*\)\s+([A-Za-z_]\w*)|\s*([A-Za-z_]\w*))\s*\([^)]*\)\s*([^{]+)\{/.exec(signature);
  const name = match ? match[1] || match[2] || "(anonymous)" : "(anonymous)";
  const ret = match ? match[3] : "";
  let constant = "0";
  if (/\bstring\b/.test(ret)) constant = '""';
  else if (/\bbool\b/.test(ret)) constant = "false";
  else if (/\berror\b|\*|\[\]|map\[|interface\{/.test(ret)) constant = "nil";
  return { name, constant };
}

function goCandidates(file, text) {
  const starts = lineStartsOf(text);
  const lines = text.split(/\r?\n/);
  const out = [];
  const seen = new Set();
  const state = {};
  let depth = 0;
  let returnConstant = "0";
  let functionName = "(anonymous)";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const masked = maskGoLine(line, state);
    const trimmed = masked.trim();
    const opens = (masked.match(/\{/g) || []).length;
    const closes = (masked.match(/\}/g) || []).length;

    if (depth === 0) {
      if (/\bfunc\b/.test(masked)) {
        const info = goSignature(masked);
        returnConstant = info.constant;
        functionName = info.name;
        depth = opens - closes;
      }
      continue;
    }

    if (trimmed && !/^\}/.test(trimmed)) {
      const base = starts[i];
      const add = (operator, relStart, relEnd, replacement) =>
        pushCandidate(
          out,
          seen,
          makeCandidate(file, text, starts, i + 1, operator, functionName, base + relStart, base + relEnd, replacement),
        );
      const rel = firstOp(masked, /<=|>=|==|!=|<|>/);
      if (rel) add("relational-flip", rel.index, rel.index + rel.length, RELATIONAL[rel.text]);
      const arith = firstOp(masked, /\*|\/|\+|-/);
      if (arith) add("arithmetic-swap", arith.index, arith.index + arith.length, ARITHMETIC[arith.text]);
      const bool = firstOp(masked, /\b(?:true|false)\b/);
      if (bool) add("boolean-literal-flip", bool.index, bool.index + bool.length, bool.text === "true" ? "false" : "true");
      const ret = /^(\s*return\s+)(.*?)(\s*)$/.exec(masked);
      if (ret && ret[2].trim() !== "") {
        add("return-constant", ret[1].length, ret[1].length + ret[2].length, returnConstant);
      }
      const iff = /^(\s*if\s+)(.*?)(\s*\{\s*)$/.exec(masked);
      if (iff) {
        const start = iff[1].length;
        const end = start + iff[2].length;
        const expr = line.slice(start, end).trim();
        if (expr) add("condition-negation", start, end, `!(${expr})`);
      }
      if (
        !/^(return|if|for|switch|select|case|default|defer|go|var|const|type|func|package|import|break|continue|else)\b/.test(trimmed) &&
        (/^[A-Za-z_][\w.]*(?::)?=/.test(trimmed) || /^[A-Za-z_][\w.]*\(/.test(trimmed) || /^\+\+|--/.test(trimmed))
      ) {
        add("remove-statement", line.length - line.trimEnd().length, line.trimEnd().length, "_ = 0");
      }
    }
    depth += opens - closes;
    if (depth < 0) depth = 0;
  }
  return out;
}

export function generateCandidates({ root, files, language, seed = 1, limit = 0, operators = null }) {
  const byLanguage = {
    typescript: typeScriptCandidates,
    python: pythonCandidates,
    go: goCandidates,
  };
  const generate = byLanguage[language];
  if (!generate) throw new Error(`no mutation generator for ${language}`);
  let candidates = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    candidates.push(...generate(file, text));
  }
  if (operators && operators.length) {
    const allowed = new Set(operators);
    candidates = candidates.filter((candidate) => allowed.has(candidate.operator));
  }
  candidates.sort((a, b) =>
    a.file.localeCompare(b.file) || a.start - b.start || a.operator.localeCompare(b.operator),
  );
  candidates = seededOrder(candidates, seed);
  return limit > 0 ? candidates.slice(0, limit) : candidates;
}

export function applyCandidate(text, candidate) {
  if (text.slice(candidate.start, candidate.end) !== candidate.original) {
    throw new Error(`candidate no longer matches ${candidate.file}:${candidate.line}`);
  }
  return text.slice(0, candidate.start) + candidate.replacement + text.slice(candidate.end);
}
