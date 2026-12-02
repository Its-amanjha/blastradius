#!/usr/bin/env python3
"""br_ast -- stdlib-only Python syntactic-facts helper for blastradius.

Contract: docs/CONTRACTS.md C3 (per-file syntactic facts, JSON in, JSON out).
Called as `<python> -I -S helpers/py/br_ast.py`.

HARD RULE: the analysed project is never imported, executed or evaluated. Source files are
read as bytes, decoded with `tokenize.detect_encoding` rules and handed to `ast.parse` only.

Python >= 3.9 syntax; it parses whatever the running interpreter supports.
"""

from __future__ import annotations

import ast
import io
import json
import os
import sys
import tokenize

HELPER = "br_ast"
VERSION = 9


class _SourceError(Exception):
    """A file-level problem that becomes the per-file `error` object."""

    def __init__(self, line, msg):
        Exception.__init__(self, msg)
        self.line = line
        self.msg = msg


# ---------------------------------------------------------------------------
# Source decoding
# ---------------------------------------------------------------------------


def _decode(data):
    """Decode source bytes exactly like the tokenizer does (PEP 263 / BOM)."""
    try:
        encoding, _ = tokenize.detect_encoding(io.BytesIO(data).readline)
    except SyntaxError as exc:
        msg = getattr(exc, "msg", None) or str(exc) or "invalid encoding declaration"
        raise _SourceError(line_for(exc), msg)
    except UnicodeDecodeError as exc:
        raise _SourceError(1, "invalid encoding declaration: %s" % exc.reason)
    try:
        return data.decode(encoding)
    except (UnicodeDecodeError, LookupError) as exc:
        reason = getattr(exc, "reason", None) or exc.__class__.__name__
        raise _SourceError(1, "could not decode source as %s: %s" % (encoding, reason))


def line_for(exc):
    """Best-effort line number for a decode failure."""
    lineno = getattr(exc, "lineno", None)
    return lineno if isinstance(lineno, int) and lineno > 0 else 1


# ---------------------------------------------------------------------------
# Expression text helpers
# ---------------------------------------------------------------------------


def expr_text(node):
    """Dotted source text of an expression, or None when it is not a dotted name."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = expr_text(node.value)
        if base is None:
            base = call_name(node.value)
        return None if base is None else base + "." + node.attr
    if isinstance(node, ast.Await):
        return expr_text(node.value)
    return None


def call_name(node):
    """Dotted name of a call's target when it is itself written in dotted form."""
    if isinstance(node, ast.Call):
        return expr_text(node.func)
    if isinstance(node, ast.Await):
        return call_name(node.value)
    return None


def assigned_value_text(node):
    """Dotted callee when the assigned value is directly a call, else None."""
    if isinstance(node, ast.Await):
        return assigned_value_text(node.value)
    if isinstance(node, ast.Call):
        return expr_text(node.func)
    return None


def pure_dotted(node):
    """`a.b.c` built only from names and attributes (no call inside), else None."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if not isinstance(node, ast.Name):
        return None
    parts.append(node.id)
    return ".".join(reversed(parts))


def local_binding_name(target):
    """`obj` for a Name target, `self.router` for a `self.<attr>` target, else None."""
    if isinstance(target, ast.Name):
        return target.id
    if (
        isinstance(target, ast.Attribute)
        and isinstance(target.value, ast.Name)
        and target.value.id == "self"
    ):
        return "self." + target.attr
    return None


def annotation_text(node):
    """Source text of an annotation, subscripts included (`dict[str, Handler]`)."""
    try:
        return ast.unparse(node)
    except Exception:  # pragma: no cover - unparse is total on parsed trees
        return None


def produced_names(node):
    """(`return` texts, `yield` texts) of one def, each in source order.

    A produced value is reported when it is a dotted name (`return self._table`) or a direct call
    (`return TestClient(app)` becomes `TestClient`), which is what makes a fixture's product
    readable without a type environment. One walk serves both, because this runs for every def.
    """
    returns = []
    yields = []
    for child, kind in _body_nodes(node):
        if kind is None or child.value is None:
            continue
        text = None if isinstance(child.value, ast.Call) else expr_text(child.value)
        if text is None:
            text = call_name(child.value)
        if text is not None:
            (returns if kind == "return" else yields).append((child.lineno, text))
    returns.sort()
    yields.sort()
    return [text for _, text in returns], [text for _, text in yields]


def _body_nodes(node):
    """(node, kind) pairs inside one def body, skipping nested defs, classes and lambdas."""
    stack = [(child, None) for child in node.body]
    out = []
    while stack:
        child, _ = stack.pop()
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            continue
        kind = None
        if isinstance(child, ast.Return):
            kind = "return"
        elif isinstance(child, (ast.Yield, ast.YieldFrom)):
            kind = "yield"
        out.append((child, kind))
        stack.extend((grandchild, None) for grandchild in ast.iter_child_nodes(child)
                     if isinstance(grandchild, (ast.expr, ast.stmt)))
    out.sort(key=lambda item: (item[0].lineno, item[0].col_offset))
    return out


def _target_names(target):
    """Bound names of a `for` target: one Name, or a flat tuple/list of Names."""
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, (ast.Tuple, ast.List)):
        names = []
        for element in target.elts:
            if not isinstance(element, ast.Name):
                return None
            names.append(element.id)
        return names
    return None


def container_literal(value):
    """(kind, element callee texts) when the value is a literal of calls, else None.

    `{"a": A(), "b": A()}` -> ("dict", ["A", "A"]), `[A(), B()]` -> ("list", ["A", "B"]).
    Anything else (a spread, a non-call element, an empty literal) gives None: nothing is guessed.
    """
    if isinstance(value, ast.Dict):
        kind = "dict"
        items = list(value.values)
        if any(item is None for item in items):
            return None
    elif isinstance(value, ast.List):
        kind, items = "list", list(value.elts)
    elif isinstance(value, ast.Tuple):
        kind, items = "tuple", list(value.elts)
    elif isinstance(value, ast.Set):
        kind, items = "set", list(value.elts)
    else:
        return None
    texts = []
    for item in items:
        if not isinstance(item, ast.Call):
            return None
        text = expr_text(item.func)
        if text is None:
            return None
        texts.append(text)
    return (kind, texts) if texts else None


def subscript_receiver(func):
    """Shape of `BASE[INDEX].member(...)`: the base name, the index and the member chain."""
    members = []
    node = func
    while isinstance(node, ast.Attribute):
        members.append(node.attr)
        node = node.value
    if not isinstance(node, ast.Subscript) or not members:
        return None  # `handlers[key]()` calls the subscript itself: C3's `subscript-call`
    base = expr_text(node.value)
    if base is None:
        return None
    members.reverse()
    index = node.slice
    keys = index.elts if isinstance(index, ast.Tuple) else [index]
    fact = {"base": base, "members": members, "index": call_arg_fact(keys[0]) if keys else {}}
    fact["subscripts"] = 1
    return fact


def decorator_text(node):
    """Decorator text without the '@' and without call arguments."""
    text = expr_text(node)
    if text is not None:
        return text
    try:
        return ast.unparse(node)
    except Exception:  # pragma: no cover - unparse is total on parsed trees
        return "<decorator>"


def _string_items(node):
    """String literals from a __all__-style sequence expression, in source order."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        out = []
        for elt in node.elts:
            out.extend(_string_items(elt))
        return out
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _string_items(node.left) + _string_items(node.right)
    return []


def _string_literal_value(node):
    """The value of a string literal, or None for any other expression."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _literal_strings(node):
    """String literals of a literally written sequence, or None when it is computed."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        out = []
        for elt in node.elts:
            items = _literal_strings(elt)
            if items is None:
                return None
            out.extend(items)
        return out
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _literal_strings(node.left)
        right = _literal_strings(node.right)
        if left is None or right is None:
            return None
        return left + right
    return None


def _is_main_guard(test):
    def is_name(node):
        return isinstance(node, ast.Name) and node.id == "__name__"

    def is_main(node):
        return isinstance(node, ast.Constant) and node.value == "__main__"

    if not isinstance(test, ast.Compare):
        return False
    if len(test.ops) != 1 or not isinstance(test.ops[0], ast.Eq):
        return False
    left, right = test.left, test.comparators[0]
    return (is_name(left) and is_main(right)) or (is_main(left) and is_name(right))


def returned_names(node):
    """Dotted texts of the `return <name>` expressions in a def body, in source order.

    Only a return whose value is a dotted name is reported (`return self._table`, `return Store`),
    which is what makes a one-line property readable without a type environment.
    """
    out = []
    pending = list(node.body)
    while pending:
        child = pending.pop()
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            continue  # a nested def returns to its own caller
        if isinstance(child, ast.Return) and child.value is not None:
            text = expr_text(child.value)
            if text is not None:
                out.append((child.lineno, text))
        pending.extend(ast.iter_child_nodes(child))
    out.sort()
    return [text for _, text in out]


def _is_globals_call(node):
    return isinstance(node, ast.Call) and expr_text(node.func) == "globals"


# ---------------------------------------------------------------------------
# Signatures
# ---------------------------------------------------------------------------


def _arg_text(arg, default):
    text = arg.arg
    if arg.annotation is not None:
        try:
            text += ": " + ast.unparse(arg.annotation)
        except Exception:  # pragma: no cover
            text += ": ?"
    if default is not None:
        try:
            text += "=" + ast.unparse(default)
        except Exception:  # pragma: no cover
            text += "=?"
    return text


def signature(name, args, returns):
    """Canonical def-line text: name, params (defaults/annotations), return annotation."""
    parts = []
    posonly = list(getattr(args, "posonlyargs", []))
    positional = posonly + list(args.args)
    defaults = list(args.defaults)
    first_default = len(positional) - len(defaults)

    for index, arg in enumerate(positional):
        default = defaults[index - first_default] if index >= first_default else None
        parts.append(_arg_text(arg, default))
        if posonly and index == len(posonly) - 1:
            parts.append("/")

    if args.vararg is not None:
        parts.append("*" + _arg_text(args.vararg, None))
    elif args.kwonlyargs:
        parts.append("*")

    for arg, default in zip(args.kwonlyargs, args.kw_defaults):
        parts.append(_arg_text(arg, default))

    if args.kwarg is not None:
        parts.append("**" + _arg_text(args.kwarg, None))

    text = name + "(" + ", ".join(parts) + ")"
    if returns is not None:
        try:
            text += " -> " + ast.unparse(returns)
        except Exception:  # pragma: no cover
            text += " -> ?"
    return text


def param_names(args):
    names = [a.arg for a in getattr(args, "posonlyargs", [])]
    names.extend(a.arg for a in args.args)
    if args.vararg is not None:
        names.append(args.vararg.arg)
    names.extend(a.arg for a in args.kwonlyargs)
    if args.kwarg is not None:
        names.append(args.kwarg.arg)
    return names


def param_annotations(args):
    """{parameter: dotted annotation text} for the parameters that are annotated."""
    every = list(getattr(args, "posonlyargs", [])) + list(args.args) + list(args.kwonlyargs)
    if args.vararg is not None:
        every.append(args.vararg)
    if args.kwarg is not None:
        every.append(args.kwarg)
    out = {}
    for arg in every:
        if arg.annotation is None:
            continue
        text = expr_text(arg.annotation)
        if text is not None:
            out[arg.arg] = text
    return out


def decorator_info(nodes):
    """(dotted decorator texts, {decorator: first positional string argument},
    {decorator: [keyword names]}, [decorator line numbers])."""
    names = []
    arguments = {}
    keywords = {}
    lines = []
    for node in nodes:
        target = node.func if isinstance(node, ast.Call) else node
        text = decorator_text(target)
        names.append(text)
        lines.append(node.lineno)
        if isinstance(node, ast.Call):
            for arg in node.args:
                if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                    arguments[text] = arg.value
                    break
            key_names = [kw.arg for kw in node.keywords if kw.arg]
            if key_names:
                keywords[text] = key_names
    return names, arguments, keywords, lines


def _safe_unparse(node):
    try:
        return ast.unparse(node)
    except Exception:  # pragma: no cover - unparse is total on parsed trees
        return "<?>"


def call_arg_fact(node):
    """One call argument: source text, plus `str` for literals and `dotted` for names."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return {"text": node.value, "str": node.value}
    fact = {"text": _safe_unparse(node)}
    dotted = expr_text(node)
    if dotted is not None:
        fact["dotted"] = dotted
    return fact


# ---------------------------------------------------------------------------
# Implicit protocol calls (additive to C3)
#
# Python runs methods nobody names: `repr(x)` is `type(x).__repr__(x)`, `x == y` is
# `__eq__`, `x[k]` is `__getitem__`. Each site below is reported with the dotted text of the
# operand and the protocol methods the interpreter tries, in order; which of them exists is
# decided cross-file by the adapter, so the helper stays a per-file syntactic report.
# ---------------------------------------------------------------------------

# left operand method, right operand (reflected) method
BINARY_METHODS = {
    ast.Add: ("__add__", "__radd__"),
    ast.Sub: ("__sub__", "__rsub__"),
    ast.Mult: ("__mul__", "__rmul__"),
    ast.MatMult: ("__matmul__", "__rmatmul__"),
    ast.Div: ("__truediv__", "__rtruediv__"),
    ast.FloorDiv: ("__floordiv__", "__rfloordiv__"),
    ast.Mod: ("__mod__", "__rmod__"),
    ast.Pow: ("__pow__", "__rpow__"),
    ast.LShift: ("__lshift__", "__rlshift__"),
    ast.RShift: ("__rshift__", "__rrshift__"),
    ast.BitOr: ("__or__", "__ror__"),
    ast.BitXor: ("__xor__", "__rxor__"),
    ast.BitAnd: ("__and__", "__rand__"),
}

UNARY_METHODS = {ast.USub: "__neg__", ast.UAdd: "__pos__", ast.Invert: "__invert__"}

# `x == y` on the left, on the right: `x.__eq__(y)`, falling back to `y.__eq__(x)`.
COMPARE_METHODS = {
    ast.Eq: ("__eq__", "__eq__"),
    ast.NotEq: ("__ne__", "__ne__"),
    ast.Lt: ("__lt__", "__gt__"),
    ast.LtE: ("__le__", "__ge__"),
    ast.Gt: ("__gt__", "__lt__"),
    ast.GtE: ("__ge__", "__le__"),
}

SUBSCRIPT_METHODS = {"getitem": "__getitem__", "setitem": "__setitem__", "delitem": "__delitem__"}

STR_METHODS = ("__str__", "__repr__")
FORMAT_METHODS = ("__format__", "__str__", "__repr__")
REPR_METHODS = ("__repr__",)
TRUTH_METHODS = ("__bool__", "__len__")
ITER_METHODS = ("__iter__",)
CONTAINS_METHODS = ("__contains__", "__iter__")

# Builtin functions that run a protocol method on an argument: name -> (kind, methods,
# which positional arguments carry the operand).
BUILTIN_SITES = {
    "repr": ("builtin", REPR_METHODS, "first"),
    "ascii": ("builtin", REPR_METHODS, "first"),
    "str": ("builtin", STR_METHODS, "first"),
    "format": ("builtin", FORMAT_METHODS, "first"),
    "print": ("builtin", STR_METHODS, "all"),
    "len": ("builtin", ("__len__",), "first"),
    "bool": ("builtin", TRUTH_METHODS, "first"),
    "hash": ("builtin", ("__hash__",), "first"),
    "abs": ("builtin", ("__abs__",), "first"),
    "iter": ("builtin", ITER_METHODS, "first"),
    "next": ("builtin", ("__next__",), "first"),
    "list": ("builtin", ITER_METHODS, "first"),
    "tuple": ("builtin", ITER_METHODS, "first"),
    "set": ("builtin", ITER_METHODS, "first"),
    "frozenset": ("builtin", ITER_METHODS, "first"),
    "sorted": ("builtin", ITER_METHODS, "first"),
    "reversed": ("builtin", ITER_METHODS, "first"),
    "enumerate": ("builtin", ITER_METHODS, "first"),
    "sum": ("builtin", ITER_METHODS, "first"),
    "any": ("builtin", ITER_METHODS, "first"),
    "all": ("builtin", ITER_METHODS, "first"),
    "min": ("builtin", ITER_METHODS, "first"),
    "max": ("builtin", ITER_METHODS, "first"),
}


# ---------------------------------------------------------------------------
# Per-file collection
# ---------------------------------------------------------------------------


class Collector(ast.NodeVisitor):
    """Collects the C3 facts of one parsed module. Never touches the filesystem."""

    def __init__(self):
        self.decls = []
        self.imports = []
        self.calls = []
        self.subscripts = []
        self.assigns = []
        self.local_assigns = []
        self.implicit = []
        self.annotations = []
        self.containers = []
        self.loops = []
        self.attrs = []
        self.narrowings = []
        self._attr_seen = set()
        self._call_funcs = set()
        self.dynamic = []
        self.dunder_all = []
        self.dunder_all_line = None
        self.dunder_all_literal = None  # None: no __all__; True: written out; False: computed
        self.main_block = False
        self.main_block_line = None
        self._frames = []  # (kind, qualname): kind is "class" or "function"
        self._ctrl = []  # enclosing "try" / "if" statements
        self._branch_depth = 0  # nesting inside if/try/for/while/match
        self._main_depth = 0  # nesting inside a module-level __main__ block
        self._dynamic_seen = set()

    # -- scope helpers ------------------------------------------------------

    def _scope(self):
        return self._frames[-1][1] if self._frames else "<module>"

    def _child_prefix(self):
        if not self._frames:
            return ""
        kind, qualname = self._frames[-1]
        return qualname + (".<locals>." if kind == "function" else ".")

    def _import_scope(self):
        for kind, _ in reversed(self._frames):
            if kind == "function":
                return "function"
        if self._ctrl:
            return self._ctrl[-1]
        return "module"

    def _dynamic(self, node, reason):
        key = (node.lineno, node.col_offset, reason)
        if key in self._dynamic_seen:
            return
        self._dynamic_seen.add(key)
        self.dynamic.append({
            "line": node.lineno,
            "_col": node.col_offset,
            "scope": self._scope(),
            "reason": reason,
        })

    def _end_line(self, node):
        end = getattr(node, "end_lineno", None)
        return end if isinstance(end, int) else node.lineno

    # -- implicit protocol sites -------------------------------------------

    def _op(self, node, kind, operand, methods, name=None):
        """One site that runs `methods` on `operand` without naming them (`repr(x)`)."""
        text = expr_text(operand)
        if text is None:
            return  # not a dotted name: nothing the adapter could type
        # A comprehension node has no position of its own; its iterable does.
        line = getattr(node, "lineno", None)
        column = getattr(node, "col_offset", None)
        if line is None:
            line = getattr(operand, "lineno", 1)
            column = getattr(operand, "col_offset", 0)
        entry = {
            "line": line,
            "_col": column,
            "scope": self._scope(),
            "kind": kind,
            "operand": text,
            "methods": list(methods),
        }
        if name is not None:
            entry["name"] = name
        self.implicit.append(entry)

    # -- imports ------------------------------------------------------------

    def visit_Import(self, node):
        scope = self._import_scope()
        for alias in node.names:
            self.imports.append({
                "line": node.lineno,
                "_col": node.col_offset,
                "module": alias.name,
                "level": 0,
                "names": [{"name": alias.name, "asname": alias.asname}],
                "star": False,
                "scope": scope,
            })
        self.generic_visit(node)

    def visit_ImportFrom(self, node):
        scope = self._import_scope()
        star = any(alias.name == "*" for alias in node.names)
        names = [] if star else [{"name": a.name, "asname": a.asname} for a in node.names]
        self.imports.append({
            "line": node.lineno,
            "_col": node.col_offset,
            "module": node.module,
            "level": node.level or 0,
            "names": names,
            "star": star,
            "scope": scope,
        })
        if star:
            self._dynamic(node, "star-import")
        self.generic_visit(node)

    # -- declarations -------------------------------------------------------

    def visit_FunctionDef(self, node):
        self._function(node)

    def visit_AsyncFunctionDef(self, node):
        self._function(node)

    def _function(self, node):
        # Decorators, defaults and annotations are evaluated in the enclosing scope.
        self._visit_decorators(node.decorator_list)
        self._visit_defaults(node.args)

        qualname = self._child_prefix() + node.name
        in_class_body = bool(self._frames) and self._frames[-1][0] == "class"
        if in_class_body:
            kind = "method"
        else:
            kind = "async_function" if isinstance(node, ast.AsyncFunctionDef) else "function"

        decorators, arguments, keywords, decorator_lines = decorator_info(node.decorator_list)
        produced = produced_names(node)
        self.decls.append({
            "qualname": qualname,
            "name": node.name,
            "kind": kind,
            "line": node.lineno,
            "_col": node.col_offset,
            "endLine": self._end_line(node),
            "decorators": decorators,
            "decoratorArgs": arguments,
            "decoratorKeywords": keywords,
            "decoratorLines": decorator_lines,
            "params": param_names(node.args),
            "paramAnnotations": param_annotations(node.args),
            "bases": [],
            "signature": signature(node.name, node.args, node.returns),
            "returns": produced[0],
            "yields": produced[1],
            "returnAnnotation": annotation_text(node.returns) if node.returns is not None else None,
        })
        self._parameter_annotations(node, qualname)

        self._frames.append(("function", qualname))
        for child in node.body:
            self.visit(child)
        self._frames.pop()

    def visit_ClassDef(self, node):
        self._visit_decorators(node.decorator_list)
        for base in node.bases:
            self.visit(base)
        for keyword in node.keywords:
            self.visit(keyword.value)

        qualname = self._child_prefix() + node.name
        bases = [decorator_text(base) for base in node.bases]
        decorators, arguments, keywords, decorator_lines = decorator_info(node.decorator_list)
        self.decls.append({
            "qualname": qualname,
            "name": node.name,
            "kind": "class",
            "line": node.lineno,
            "_col": node.col_offset,
            "endLine": self._end_line(node),
            "decorators": decorators,
            "decoratorArgs": arguments,
            "decoratorKeywords": keywords,
            "decoratorLines": decorator_lines,
            "params": [],
            "paramAnnotations": {},
            "bases": bases,
            "signature": node.name + "(" + ", ".join(bases) + ")",
            "returns": [],
            "yields": [],
            "returnAnnotation": None,
        })

        self._frames.append(("class", qualname))
        for child in node.body:
            self.visit(child)
        self._frames.pop()

    def _parameter_annotations(self, node, qualname):
        """Parameter annotations as type facts: `{scope: <def>, name: <param>, text}`."""
        every = list(getattr(node.args, "posonlyargs", [])) + list(node.args.args) + list(node.args.kwonlyargs)
        if node.args.vararg is not None:
            every.append(node.args.vararg)
        if node.args.kwarg is not None:
            every.append(node.args.kwarg)
        for arg in every:
            if arg.annotation is None:
                continue
            text = annotation_text(arg.annotation)
            if text is None:
                continue
            self.annotations.append({
                "line": node.lineno,
                "_col": node.col_offset,
                "scope": qualname,
                "name": arg.arg,
                "text": text,
            })

    def _visit_decorators(self, nodes):
        for node in nodes:
            self.visit(node)

    def _visit_defaults(self, args):
        for node in args.defaults:
            self.visit(node)
        for node in args.kw_defaults:
            if node is not None:
                self.visit(node)
        for arg in list(getattr(args, "posonlyargs", [])) + list(args.args):
            if arg.annotation is not None:
                self.visit(arg.annotation)
        for arg in args.kwonlyargs:
            if arg.annotation is not None:
                self.visit(arg.annotation)
        if args.vararg is not None and args.vararg.annotation is not None:
            self.visit(args.vararg.annotation)
        if args.kwarg is not None and args.kwarg.annotation is not None:
            self.visit(args.kwarg.annotation)

    # -- control-flow context (import scope only) ---------------------------

    def visit_Try(self, node):
        self._ctrl.append("try")
        self._branch_depth += 1
        self.generic_visit(node)
        self._branch_depth -= 1
        self._ctrl.pop()

    def visit_TryStar(self, node):  # Python >= 3.11
        self.visit_Try(node)

    def visit_If(self, node):
        self._truth(node, node.test)
        self._narrowing(node)
        is_main = not self._frames and _is_main_guard(node.test)
        if is_main:
            self.main_block = True
            if self.main_block_line is None:
                self.main_block_line = node.lineno
        self._ctrl.append("if")
        if is_main:
            self._main_depth += 1
        self._branch_depth += 1
        self.generic_visit(node)
        self._branch_depth -= 1
        if is_main:
            self._main_depth -= 1
        self._ctrl.pop()

    def _narrowing(self, node):
        """`if isinstance(name, Cls):` makes `name` a `Cls` in the body: `{scope, name, type, line, endLine}`."""
        test = node.test
        if not (self._frames and self._frames[-1][0] == "function" and node.body):
            return
        if not (isinstance(test, ast.Call) and expr_text(test.func) == "isinstance" and len(test.args) == 2):
            return
        target, kind = test.args
        type_text = pure_dotted(kind)
        if not isinstance(target, ast.Name) or type_text is None:
            return  # a tuple of types, or a non-name operand, proves no single class
        self.narrowings.append({
            "line": node.body[0].lineno,
            "_col": node.col_offset,
            "endLine": getattr(node.body[-1], "end_lineno", node.body[-1].lineno),
            "scope": self._scope(),
            "name": target.id,
            "type": type_text,
        })

    def visit_NamedExpr(self, node):
        # `while (field := await reader.next()) is not None:` binds `field` like an assignment.
        self._assignment(node, [node.target], node.value)
        self.generic_visit(node)

    def _visit_branch(self, node):
        """A binding made here may not be the one in force at the call site."""
        self._branch_depth += 1
        self.generic_visit(node)
        self._branch_depth -= 1

    def _truth(self, node, operand):
        """`if x:` / `not x` read a value as true or false."""
        self._op(node, "truth", operand, TRUTH_METHODS)

    def visit_While(self, node):
        self._truth(node, node.test)
        self._visit_branch(node)

    def visit_Assert(self, node):
        self._truth(node, node.test)
        self.generic_visit(node)

    def visit_IfExp(self, node):
        self._truth(node, node.test)
        self.generic_visit(node)

    def visit_BoolOp(self, node):
        # Every operand but the last is read for its truth value; the last one is the result.
        for value in node.values[:-1]:
            self._truth(node, value)
        self.generic_visit(node)

    def visit_For(self, node):
        self._op(node, "iter", node.iter, ITER_METHODS)
        self._loop(node)
        self._visit_branch(node)

    def visit_AsyncFor(self, node):
        self._op(node, "iter", node.iter, ITER_METHODS)
        self._loop(node)
        self._visit_branch(node)

    def visit_comprehension(self, node):
        self._op(node, "iter", node.iter, ITER_METHODS)
        self.generic_visit(node)

    def visit_With(self, node):
        for item in node.items:
            self._op(node, "with", item.context_expr, ("__enter__",))
            self._op(node, "with", item.context_expr, ("__exit__",))
        self.generic_visit(node)

    def visit_AsyncWith(self, node):
        for item in node.items:
            self._op(node, "with", item.context_expr, ("__aenter__",))
            self._op(node, "with", item.context_expr, ("__aexit__",))
        self.generic_visit(node)

    def visit_Compare(self, node):
        left = node.left
        for index, op in enumerate(node.ops):
            right = node.comparators[index]
            pair = COMPARE_METHODS.get(type(op))
            if pair is not None:
                self._op(node, "compare", left, (pair[0],))
                self._op(node, "compare", right, (pair[1],))
            elif isinstance(op, (ast.In, ast.NotIn)):
                self._op(node, "contains", right, CONTAINS_METHODS)
            left = right
        self.generic_visit(node)

    def visit_BinOp(self, node):
        if isinstance(node.op, ast.Mod) and _string_literal_value(node.left) is not None:
            self._percent_sites(node)
        else:
            pair = BINARY_METHODS.get(type(node.op))
            if pair is not None:
                self._op(node, "binary", node.left, (pair[0],))
                self._op(node, "binary", node.right, (pair[1],))
        self.generic_visit(node)

    def _percent_sites(self, node):
        """`"%s" % x` runs `__str__`, `"%r" % x` runs `__repr__`."""
        text = _string_literal_value(node.left)
        if text is None:
            return
        methods = ()
        if "%r" in text:
            methods += REPR_METHODS
        if "%s" in text:
            methods += tuple(m for m in STR_METHODS if m not in methods)
        if not methods:
            return
        targets = node.right.elts if isinstance(node.right, ast.Tuple) else [node.right]
        for item in targets:
            self._op(node, "str", item, methods)

    def visit_UnaryOp(self, node):
        if isinstance(node.op, ast.Not):
            self._truth(node, node.operand)
        else:
            method = UNARY_METHODS.get(type(node.op))
            if method is not None:
                self._op(node, "unary", node.operand, (method,))
        self.generic_visit(node)

    def visit_JoinedStr(self, node):
        """An f-string renders each `{...}` with `__format__`, `!r`/`!a` with `__repr__`."""
        for value in node.values:
            if not isinstance(value, ast.FormattedValue):
                continue
            if value.conversion in (ord("r"), ord("a")):
                methods = REPR_METHODS
            elif value.conversion == ord("s"):
                methods = STR_METHODS
            else:
                methods = FORMAT_METHODS
            self._op(node, "format", value.value, methods)
        self.generic_visit(node)

    def _loop(self, node):
        """`for <target> in <iterable>`: what each bound name iterates over."""
        scope = self._scope()
        iterable = expr_text(node.iter)
        role = "element"
        if isinstance(node.iter, ast.Call):
            callee = expr_text(node.iter.func)
            tail = callee.rsplit(".", 1)[-1] if callee else None
            receiver = callee.rpartition(".")[0] if callee and "." in callee else None
            if tail in ("items", "keys", "values") and receiver:
                iterable, role = receiver, {"items": "item", "keys": "key", "values": "value"}[tail]
            elif tail == "enumerate" and node.iter.args:
                iterable, role = expr_text(node.iter.args[0]), "pair"
            elif tail == "zip":
                names = _target_names(node.target)
                if names is not None and len(names) == len(node.iter.args):
                    for index, (name, arg) in enumerate(zip(names, node.iter.args)):
                        text = expr_text(arg)
                        if text is not None:
                            self._add_loop(node, scope, name, text, "element", index)
                return
        names = _target_names(node.target)
        if names is None or iterable is None:
            return
        if role == "pair":
            if len(names) == 2:
                self._add_loop(node, scope, names[1], iterable, "element", 1)
            return
        if role in ("item", "key", "value"):
            if len(names) == 1:
                self._add_loop(node, scope, names[0], iterable, "value" if role == "item" else role, None)
            elif role == "item" and len(names) == 2:
                self._add_loop(node, scope, names[0], iterable, "key", 0)
                self._add_loop(node, scope, names[1], iterable, "value", 1)
            return
        if len(names) == 1:
            self._add_loop(node, scope, names[0], iterable, "element", None)

    def _add_loop(self, node, scope, name, iterable, role, index):
        self.loops.append({
            "line": node.lineno,
            "_col": node.col_offset,
            "scope": scope,
            "name": name,
            "iterable": iterable,
            "role": role,
            "index": index,
        })

    def visit_Match(self, node):  # Python >= 3.10
        self._visit_branch(node)

    # -- calls --------------------------------------------------------------

    def visit_Call(self, node):
        func = node.func
        self._call_funcs.add(id(func))
        callee = expr_text(func)

        is_getattr_target = isinstance(func, ast.Call) and expr_text(func.func) in (
            "getattr",
            "builtins.getattr",
        )
        if is_getattr_target:
            # getattr(obj, name)() -- the call target is built from a string.
            self._dynamic(node, "getattr")
        elif callee is None:
            # `BASE[key].member()` is a shaped receiver, not a dynamic one: the call carries
            # `viaSubscript` instead (see below). Everything else with no dotted target is dynamic.
            if subscript_receiver(func) is None:
                reason = "subscript-call" if isinstance(func, ast.Subscript) else "dynamic-call"
                self._dynamic(node, reason)
        elif callee in ("exec", "eval", "builtins.exec", "builtins.eval"):
            self._dynamic(node, "exec-eval")
        elif callee in ("importlib.import_module", "import_module"):
            first = node.args[0] if node.args else None
            if not (isinstance(first, ast.Constant) and isinstance(first.value, str)):
                self._dynamic(node, "importlib-var")
        elif callee.endswith(".getfixturevalue"):
            self._dynamic(node, "getfixturevalue")

        call = {
            "line": node.lineno,
            "_col": node.col_offset,
            "scope": self._scope(),
            "callee": callee,
            "args": [call_arg_fact(arg) for arg in node.args],
            "keywords": {kw.arg: call_arg_fact(kw.value) for kw in node.keywords if kw.arg},
        }
        if callee is None:
            via = subscript_receiver(func)
            if via is not None:
                call["viaSubscript"] = via
        if self._main_depth > 0:
            call["inMainBlock"] = True
        self.calls.append(call)
        self._call_protocol_sites(node, func, callee)
        self.generic_visit(node)

    def _call_protocol_sites(self, node, func, callee):
        """`repr(x)`, `len(x)`, ... and `x(...)` on an instance (`__call__`)."""
        if callee is None:
            return
        if "." not in callee:
            site = BUILTIN_SITES.get(callee)
            if site is not None:
                kind, methods, which = site
                args = node.args if which == "all" else node.args[:1]
                for arg in args:
                    self._op(node, kind, arg, methods, name=callee)
                return
            # A call whose target is a plain name may be an instance of a class with `__call__`.
            self._op(node, "call", func, ("__call__",))

    def visit_Subscript(self, node):
        if _is_globals_call(node.value):
            self._dynamic(node, "globals-subscript")
        else:
            target = expr_text(node.value)
            if isinstance(node.ctx, ast.Load) and target is not None:
                # `x[k]` reads through `type(x).__getitem__`; the Node side resolves the type.
                self.subscripts.append({
                    "line": node.lineno,
                    "_col": node.col_offset,
                    "scope": self._scope(),
                    "target": target,
                })
            for kind, context in (("getitem", ast.Load), ("setitem", ast.Store), ("delitem", ast.Del)):
                if isinstance(node.ctx, context):
                    self._op(node, kind, node.value, (SUBSCRIPT_METHODS[kind],))
        self.generic_visit(node)

    def visit_Attribute(self, node):
        """`obj.attr` read inside a def: `{line, scope, receiver, attr}`, once per scope.

        Feeds property links (`info.current_app` runs a property body). A call target is a
        call, recorded by visit_Call, so it is skipped here.
        """
        if (
            isinstance(node.ctx, ast.Load)
            and self._frames
            and self._frames[-1][0] == "function"
            and id(node) not in self._call_funcs
        ):
            receiver = pure_dotted(node.value)
            if receiver is not None:
                key = (self._scope(), receiver, node.attr)
                if key not in self._attr_seen:
                    self._attr_seen.add(key)
                    self.attrs.append({
                        "line": node.lineno,
                        "_col": node.col_offset,
                        "scope": key[0],
                        "receiver": receiver,
                        "attr": node.attr,
                    })
        self.generic_visit(node)

    # -- assignments --------------------------------------------------------

    def visit_Assign(self, node):
        self._assignment(node, node.targets, node.value)
        self.generic_visit(node)

    def visit_AnnAssign(self, node):
        name = local_binding_name(node.target)
        text = annotation_text(node.annotation)
        if name is not None and text is not None:
            self.annotations.append({
                "line": node.lineno,
                "_col": node.col_offset,
                "scope": self._scope(),
                "name": name,
                "text": text,
            })
        self._assignment(node, [node.target], node.value)
        self.generic_visit(node)

    def visit_AugAssign(self, node):
        self._assignment(node, [node.target], node.value)
        self.generic_visit(node)

    def _assignment(self, node, targets, value):
        if self._frames:
            self._local_assignment(node, targets, value)
            return
        self._module_assignment(node, targets, value)

    def _container(self, node, targets, value):
        """A literal collection of calls bound to one name: `{line, scope, name, kind, elements}`."""
        if value is None:
            return
        found = container_literal(value)
        if found is None:
            return
        kind, elements = found
        for target in targets:
            name = local_binding_name(target)
            if name is None:
                continue
            self.containers.append({
                "line": node.lineno,
                "_col": node.col_offset,
                "scope": self._scope(),
                "name": name,
                "kind": kind,
                "elements": elements,
            })

    def _local_assignment(self, node, targets, value):
        """A binding written inside a def: `obj = Class(...)`, `self.router = Class(...)`.

        Additive to C3 (see helpers/py/README.md): the same fields as a module-level
        assign, plus `scope`, plus `branch` for a binding made inside an if/try/for/while/match.
        """
        if self._frames[-1][0] != "function" or value is None:
            return  # a class-body attribute is not a local binding
        self._container(node, targets, value)
        scope = self._frames[-1][1]
        text = assigned_value_text(value)
        # `info = self._info`: the local holds whatever the dotted name holds.
        alias = pure_dotted(value)
        branch = self._branch_depth > 0
        for target in targets:
            name = local_binding_name(target)
            if name is None:
                continue
            self.local_assigns.append({
                "line": node.lineno,
                "_col": node.col_offset,
                "scope": scope,
                "name": name,
                "value": text,
                "alias": alias,
                "branch": branch,
            })

    def _module_assignment(self, node, targets, value):
        self._container(node, targets, value)
        for target in targets:
            if not isinstance(target, ast.Name):
                continue
            if target.id == "__all__" and value is not None:
                if self.dunder_all_line is None:
                    self.dunder_all_line = node.lineno
                literal = _literal_strings(value)
                if literal is None:
                    # `__all__ = mod.ALL` / a comprehension: the names are not in the source.
                    self.dunder_all_literal = False
                else:
                    if self.dunder_all_literal is None:
                        self.dunder_all_literal = True
                    self.dunder_all.extend(literal)
            if isinstance(value, ast.Call):
                callee = expr_text(value.func)
                if callee is not None:
                    self.assigns.append({
                        "line": node.lineno,
                        "_col": node.col_offset,
                        "name": target.id,
                        "value": callee,
                    })


# ---------------------------------------------------------------------------
# Request handling
# ---------------------------------------------------------------------------


def _sorted(entries):
    entries.sort(key=lambda entry: (entry["line"], entry["_col"]))
    for entry in entries:
        del entry["_col"]
    return entries


def collect(text, filename):
    """Syntactic facts of one module's source text."""
    tree = ast.parse(text, filename=filename)
    collector = Collector()
    collector.visit(tree)
    return {
        "decls": _sorted(collector.decls),
        "imports": _sorted(collector.imports),
        "calls": _sorted(collector.calls),
        "subscripts": _sorted(collector.subscripts),
        "assigns": _sorted(collector.assigns),
        "localAssigns": _sorted(collector.local_assigns),
        "implicit": _sorted(collector.implicit),
        "annotations": _sorted(collector.annotations),
        "containers": _sorted(collector.containers),
        "loops": _sorted(collector.loops),
        "attrs": _sorted(collector.attrs),
        "narrowings": _sorted(collector.narrowings),
        "dunderAll": list(collector.dunder_all),
        "dunderAllLine": collector.dunder_all_line,
        "dunderAllLiteral": collector.dunder_all_literal,
        "mainBlock": collector.main_block,
        "mainBlockLine": collector.main_block_line,
        "dynamic": _sorted(collector.dynamic),
    }


def empty_entry(file):
    return {
        "file": file,
        "error": None,
        "decls": [],
        "imports": [],
        "calls": [],
        "subscripts": [],
        "assigns": [],
        "localAssigns": [],
        "implicit": [],
        "annotations": [],
        "containers": [],
        "loops": [],
        "attrs": [],
        "narrowings": [],
        "dunderAll": [],
        "dunderAllLine": None,
        "dunderAllLiteral": None,
        "mainBlock": False,
        "mainBlockLine": None,
        "dynamic": [],
    }


def abs_path_for(root, rel):
    parts = [part for part in rel.replace("\\", "/").split("/") if part not in ("", ".")]
    path = root
    for part in parts:
        path = os.path.join(path, part)
    return path


def analyse_file(root, rel, sources=None):
    """Per-file entry; never raises. `sources` overrides the disk read for a path."""
    file = rel.replace("\\", "/")
    while file.startswith("./"):
        file = file[2:]
    entry = empty_entry(file)
    override = sources.get(file) if sources else None
    if override is not None:
        try:
            facts = collect(override, file)
        except SyntaxError as exc:
            entry["error"] = {"line": line_for(exc), "msg": exc.msg or "invalid syntax"}
            return entry
        except Exception as exc:  # pragma: no cover - defensive
            entry["error"] = {"line": 1, "msg": exc.__class__.__name__}
            return entry
        entry.update(facts)
        return entry
    try:
        with open(abs_path_for(root, file), "rb") as handle:
            data = handle.read()
    except OSError as exc:
        reason = getattr(exc, "strerror", None) or exc.__class__.__name__
        entry["error"] = {"line": 1, "msg": "could not read file: " + str(reason)}
        return entry

    try:
        facts = collect(_decode(data), file)
    except _SourceError as exc:
        entry["error"] = {"line": exc.line, "msg": exc.msg}
        return entry
    except SyntaxError as exc:
        entry["error"] = {"line": line_for(exc), "msg": exc.msg or "invalid syntax"}
        return entry
    except ValueError as exc:  # e.g. source with NUL bytes
        entry["error"] = {"line": 1, "msg": str(exc) or "invalid source"}
        return entry
    except RecursionError:
        entry["error"] = {"line": 1, "msg": "source nesting too deep"}
        return entry
    except Exception as exc:  # one bad file must never kill the run
        entry["error"] = {"line": 1, "msg": exc.__class__.__name__}
        return entry

    entry.update(facts)
    return entry


def python_version():
    return "%d.%d.%d" % (sys.version_info[0], sys.version_info[1], sys.version_info[2])


def analyse_request(root, files, sources=None):
    """The full stdout document for one request."""
    ordered = []
    seen = set()
    for rel in files:
        norm = rel.replace("\\", "/")
        if norm in seen:
            continue
        seen.add(norm)
        ordered.append(norm)
    ordered.sort()
    return {
        "helper": HELPER,
        "version": VERSION,
        "python": python_version(),
        "files": [analyse_file(root, rel, sources) for rel in ordered],
    }


def _reconfigure_stdout():
    try:
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    except (AttributeError, ValueError):  # pragma: no cover
        pass


def main(argv=None):
    _reconfigure_stdout()

    raw = b""
    try:
        raw = sys.stdin.buffer.read()
    except Exception:  # pragma: no cover - stdin always has a buffer in practice
        raw = sys.stdin.read()

    try:
        if isinstance(raw, bytes):
            request = json.loads(raw.decode("utf-8"))
        else:
            request = json.loads(raw)
    except Exception as exc:
        sys.stderr.write("br_ast: invalid stdin JSON: %s\n" % exc)
        return 2

    if not isinstance(request, dict):
        sys.stderr.write("br_ast: stdin must be a JSON object\n")
        return 2

    root = request.get("root")
    files = request.get("files")
    if not isinstance(root, str) or not root:
        sys.stderr.write("br_ast: 'root' must be a non-empty string\n")
        return 2
    if not isinstance(files, list) or not all(isinstance(item, str) for item in files):
        sys.stderr.write("br_ast: 'files' must be an array of strings\n")
        return 2

    sources = request.get("sources")
    if sources is not None:
        if not isinstance(sources, dict) or not all(
            isinstance(key, str) and isinstance(value, str) for key, value in sources.items()
        ):
            sys.stderr.write("br_ast: 'sources' must be an object of path -> source text\n")
            return 2
        sources = {key.replace("\\", "/"): value for key, value in sources.items()}

    document = analyse_request(root, files, sources)
    # Python literals may contain lone UTF-16 surrogates. Escape non-ASCII
    # code points so every result can be written to the UTF-8 protocol pipe.
    sys.stdout.write(json.dumps(document, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
