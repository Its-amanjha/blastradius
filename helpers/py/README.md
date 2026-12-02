# `br_ast` — Python syntactic-facts helper

One stdlib-only Python script that reads a list of files and prints per-file syntactic facts as
JSON. The Node adapter does all cross-file resolution (imports → modules → symbols); this helper
only reports what one file literally contains.

Contract: [`docs/CONTRACTS.md`](../../docs/CONTRACTS.md) **C3**.
Tests: [`tests/`](tests/).

## Invocation

```
<python> -I -S helpers/py/br_ast.py    # JSON on stdin, JSON on stdout
```

`-I` keeps a project file named `json.py` from shadowing the stdlib and drops the script
directory from `sys.path` (this is why the helper is a single file with no local imports). `-S`
skips `site`, so a venv `.pth` file cannot run code.

stdin:

```json
{ "root": "C:/abs/project", "files": ["shop/cart.py", "tests/conftest.py"] }
```

stdout: `{ "helper": "br_ast", "version": 6, "python": "3.13.14", "files": [ … ] }`, one entry per
file in the order documented by C3.

Exit codes: `0` on success (including files that fail to parse or cannot be read — each gets an
`error` object), `2` only for malformed stdin (not JSON, not an object, missing/invalid `root` or
`files`). Nothing is written to stderr on the success path.

## Safety rules this script keeps

- The analysed project is **never imported, executed or evaluated**. Files are read as bytes,
  decoded with `tokenize.detect_encoding` rules (PEP 263 cookie, UTF-8 BOM) and passed to
  `ast.parse` only.
- No network, no subprocesses, no filesystem writes.
- One `ast` pass per file; the file is read once.

## Field notes (`C3` leaves some details open; these are the choices made)

| Field | Behaviour |
|---|---|
| `decls[].qualname` | Nested classes/methods use dots (`Outer.Inner.method`). A def inside a function uses `outer.<locals>.inner` (Python's own `__qualname__` rule), including a class defined inside a function and its methods. |
| `decls[].kind` | `method` when the def is directly in a class body (async or not); `async_function`/`function` otherwise; `class` for classes. |
| `decls[].params` | All parameter names in source order: positional-only, positional, `*args`, keyword-only, `**kwargs` (the `*`/`**` markers are not part of the names). |
| `decls[].signature` | Canonical def line without `def`/`async` and without decorators: `name(posonly, arg: int=1, *args, kw, **kw) -> Ret`. Defaults and annotations are `ast.unparse`d, so bodies and comments never change it. A class signature is `Name(Base1, Base2)`; `metaclass=`/keyword bases are not included. |
| `decls[].decorators` | Dotted target of each decorator, no `@`, no call arguments (`app.route`). A decorator that is not a dotted name falls back to `ast.unparse`. |
| `decls[].decoratorArgs` | Always present; maps decorator text → first **positional** string literal in its call (`{"router.post": "/api/checkout"}`). Keyword arguments are ignored, so `@app.task(bind=True)` gives `{}`. |
| `decls[].endLine` | `end_lineno` of the whole def/class (body included). |
| `imports[]` | `import a.b as c` produces one entry per alias with `module: "a.b"`, `level: 0`, `names: [{"name": "a.b", "asname": "c"}]`. `from x import y as z, w` gives one entry with both names. `from . import x` gives `"module": null`, `"level": 1`. A star import gives `"star": true`, `"names": []` and a `dynamic` entry. |
| `imports[].scope` | `function` if inside any def/async def (nearest function wins), else the innermost enclosing `try` (`try`/`except`/`else`/`finally`/`try*`) → `try`, else the innermost `if` → `if`, else `module`. A class body counts as `module`. |
| `calls[]` | Every `ast.Call`, with `scope` = innermost enclosing class/function qualname or `<module>`. `callee` is the dotted source text (`mod.fn`, `self.save`, `super().x` → `super.x`) or `null` when the target is not a dotted name. Decorator expressions and parameter defaults are recorded in the enclosing scope, because that is where they run. |
| `calls[]` duplicates | `super().x()` yields both `super.x` (the call) and `super` (the inner call to `super()`); both are real calls. |
| `assigns[]` | Module-level only (no enclosing class or function, but `if`/`try` at module level counts): `name = Call(...)` with a dotted callee → `{"line", "name", "value": "CallTarget"}`. Annotated assignments count; tuple targets and non-call values do not. Function-local bindings are reported separately in `localAssigns` (see below), so this list keeps its documented shape. |
| `dunderAll` | String items of module-level `__all__ = [...]`, `+=` and `annassign`, in source order (nested list/tuple/set literals and `+` concatenation are flattened). |
| `mainBlock` | True when a module-level `if __name__ == "__main__":` exists (either operand order). |
| `dynamic[]` | See below. Deduplicated per (line, column, reason). |
| `error` | `{"line": <int>, "msg": <string>}` with every other list empty. Syntax errors use `SyntaxError.msg`; decode/read failures get a readable message. |
| Ordering | Files sorted by path (posix, duplicates removed); `decls`/`imports`/`calls`/`assigns`/`dynamic` sorted by line then column (`column` is not emitted); `dunderAll` keeps source order. JSON is emitted compact with a stable key order and a trailing newline, so identical input gives byte-identical output. |
| Paths | `file` is echoed as posix, relative to `root`; backslashes in the request are normalised. A `./` prefix is stripped. |

### `dynamic[].reason` values

| reason | Trigger |
|---|---|
| `getattr` | `getattr(...)` used as a call target: `getattr(obj, name)()`. |
| `globals-subscript` | `globals()[...]` anywhere. |
| `importlib-var` | `importlib.import_module(<non-literal>)` (also bare `import_module(...)`). A literal string argument is not dynamic. |
| `getfixturevalue` | Any call ending in `.getfixturevalue` (`request.getfixturevalue("db")`). |
| `subscript-call` | Call whose target is a subscript: `table[key]()`. |
| `star-import` | `from m import *`. |
| `exec-eval` | `exec(...)`, `eval(...)` (and the `builtins.` forms). |
| `dynamic-call` | **Not in C3's list.** A call whose target is neither dotted nor a subscript, e.g. `(a or b)()` or `make()()`. C3 requires every call with `callee: null` to appear in `dynamic`, and none of the listed reasons fits, so this one was added. Reported as a deviation. |

## Additive extensions (used by the Python adapter)

These fields are **additions** to C3, not replacements; every C3 field keeps its meaning.

| stdin | effect |
|---|---|
| `"sources": {"<path>": "<text>"}` | Overrides the disk read for that path (the path is still listed in `files`). The adapter uses it to parse old revisions from `git show` without writing files, so a changed-file diff can compare signatures. A missing/undefined entry falls back to reading `root/<path>`. Malformed `sources` (not an object of strings) exits 2 like other bad stdin. |

| extra output field | meaning |
|---|---|
| `calls[].args` | Positional arguments, in order: `{"text": <source text>}`, plus `"str": <value>` for string literals and `"dotted": <dotted name>` for `Name`/`Attribute` arguments. Used to detect `path("checkout/", view)` and function-valued arguments. |
| `calls[].keywords` | `{keyword: <arg fact>}` for `call(name=...)`; `**kwargs` is skipped (no name). |
| `calls[].inMainBlock` | `true` only for calls written inside a module-level `if __name__ == "__main__":` block (omitted otherwise); those functions become `cli` entry points. |
| `decls[].decoratorKeywords` | `{decorator: [keyword names]}` — needed to tell a parametrised `@pytest.fixture(params=[...])` from a plain one. |
| `decls[].paramAnnotations` | `{parameter: dotted annotation text}` for annotated parameters (empty object for classes and unannotated defs). Used to tell a receiver whose class is known (`box: Box`) from one that is not. Subscripted annotations (`dict[str, Handler]`) are not dotted names and appear only in `annotations`. |
| `decls[].decoratorLines` | Line number of each decorator, in source order — the registration site of a route/task entry (`@router.post` lives one line above the `def`). |
| `dunderAllLine` | Line of the first `__all__` assignment (`null` when absent) — the registration site of a `public-api` entry. |
| `mainBlockLine` | Line of the module-level `if __name__ == "__main__":` (`null` when absent) — the registration site of a `cli` entry. |
| `decls[].returns` | Dotted texts of the `return` values in the def's own body, in source order: `["self._table"]`, `["Store"]`, and the callee of a returned call (`return TestClient(app)` gives `["TestClient"]`). A `return` of anything that is neither a dotted name nor a call (`return 1`, `return x + y`) is not listed, and a nested def's returns belong to that def. Always present (`[]` for classes). Follows a one-line `@property` (`return self._router`) and types a pytest fixture. |
| `decls[].yields` | The same, for `yield`/`yield from`, so a generator fixture (`yield Client()`) can be typed. |
| `decls[].returnAnnotation` | Source text of the return annotation (may be null), e.g. `Client` or `dict[str, Handler]`. |
| `subscripts` | Reads through `__getitem__`: `[{"line", "scope", "target"}]`, `target` being the dotted text of the value read (`x` in `x[k]`). Subscript *assignments* (`x[k] = v`, which would be `__setitem__`) are not listed. Annotation subscripts (`list[int]`) are listed too and are simply ignored by the adapter when the target is not a project class. Used to link `x[k]` to `Class.__getitem__` when the adapter knows the class of `x`. |
| `annotations` | Type facts written in the source: `[{line, scope, name, text}]`. One entry per annotated parameter (`scope` = the def), annotated local, annotated `self.<attr>` (`scope` = the method) and annotated class-body attribute (`scope` = the class); `scope` is `<module>` at module level. `text` is the annotation as written, subscripts included (`dict[str, Handler]`). Used to type a container (`headers: dict[str, Handler]` then `headers[key].run()`) and to type a fixture parameter. |
| `containers` | Literal collections of calls bound to one name: `[{line, scope, name, kind, elements}]`, `kind` being `dict`/`list`/`tuple`/`set` and `elements` the dotted callee texts in source order (`{"a": A(), "b": A()}` gives `["A", "A"]`). A literal with a spread, an empty literal or a non-call element is not reported. Whether the elements name one class is the adapter's decision. |
| `loops` | `for` targets: `[{line, scope, name, iterable, role, index}]`. `iterable` is the dotted text iterated over (`self.dicts` for `for d in self.dicts`, the receiver for `.items()`/`.values()`/`.keys()`, the argument for `enumerate(...)`, the matching argument for `zip(...)`); `role` is `element`, `key` or `value`; `index` is the position in a tuple target where it matters. What the element class is comes from `annotations`/`containers` of the iterable. |
| `calls[].viaSubscript` | Present on a call whose receiver is a subscript: `BASE[INDEX].member(...)` gives `{base: "headers", index: {text: "key"}, members: ["run"]}`, and the call keeps `callee: null` (C3). A call on the subscript itself (`handlers[key]()`), a nested subscript (`a[0][1].m()`) and a longer attribute chain stay plain computed targets with no shape. |
| `attrs` | Attribute reads inside a def, once per scope: `[{line, scope, receiver, attr}]` for `receiver.attr` in load context where `receiver` is built from names and attributes only (`info.current_app` gives receiver `info`, `self.a.b` gives `self` / `a` and `self.a` / `b`). The callee of a call (`obj.run()`) is a call and is not listed. Used to link a read to a `@property`/`@cached_property`/`@reify` body. |
| `narrowings` | `if isinstance(name, Cls):` inside a def: `[{line, endLine, scope, name, type}]`, where `line..endLine` is the body and `type` the dotted class. A tuple of types or a non-name operand is not listed. |
| `localAssigns` | Bindings written inside a def, one entry per target: `[{"line", "scope", "name", "value", "alias", "branch"}]`. `scope` is the enclosing function qualname (`handle`, `App.__init__`); `name` is the bound name (`obj`) or `self.<attr>` (`self.router`); `value` is the dotted callee of a direct call (`Response`, `pack.Response`) and `null` for any other value (`a = 1`, `b = items[0]`, `d: Response`); `alias` is the dotted name a plain copy reads (`info = self._info` gives `self._info`, `self._m = message` gives `message`) and `null` otherwise, including any dotted text with a call inside; `branch` is true when the binding sits inside an `if`/`elif`/`else`/`try`/`except`/`finally`/`for`/`while`/`match` of the same def. A class-body binding (`class C: inner = Factory()`) is not a local binding and is not listed. Tuple targets, `self.x.attr` targets and `x[k] = v` are not listed either. A walrus (`field := reader.next()`) is listed like an assignment. Additive to C3, used to resolve `obj.method()` and `self.attr.method()` from `obj = Class(...)` without guessing. |
| `implicit` | Sites that run a protocol method the source never names: `[{"line", "scope", "kind", "operand", "methods", "name"}]`. `operand` is the dotted text of the value the method is looked up on (`x`, `self.router`, `cart`), `methods` the protocol methods the interpreter tries in order, `kind` which syntax produced the site, and `name` the builtin function for a `builtin` site. See the table below. Used to link `repr(cart)` to `Cart.__repr__`. |

### `implicit[].kind` values

| kind | Site | `methods` |
|---|---|---|
| `builtin` | `repr(x)`, `ascii(x)`, `str(x)`, `format(x)`, `print(x)`, `len(x)`, `bool(x)`, `hash(x)`, `abs(x)`, `iter(x)`, `next(x)`, `list(x)`, `tuple(x)`, `set(x)`, `frozenset(x)`, `sorted(x)`, `reversed(x)`, `enumerate(x)`, `sum(x)`, `any(x)`, `all(x)`, `min(x)`, `max(x)` | `__repr__`, `__str__`→`__repr__`, `__format__`→`__str__`→`__repr__`, `__len__`, `__bool__`→`__len__`, `__hash__`, `__abs__`, `__iter__`, `__next__` |
| `format` | an f-string field: `f"{x}"`, `f"{x!r}"`, `f"{x!s}"` | `__format__`→`__str__`→`__repr__`, `__repr__` for `!r`/`!a`, `__str__`→`__repr__` for `!s` |
| `str` | `"%s" % x`, `"%r" % x` | `__str__`→`__repr__`, `__repr__` |
| `compare` | `x == y`, `x != y`, `x < y`, `<=`, `>`, `>=` | the left operand's method, then the right operand's reflected one (`__lt__`/`__gt__`, …) |
| `contains` | `item in x` | `__contains__`→`__iter__` |
| `truth` | `if x:`, `while x:`, `not x`, the operands of `and`/`or` that are read, `assert x`, `a if x else b` | `__bool__`→`__len__` |
| `iter` | `for _ in x:`, a comprehension's iterable | `__iter__` |
| `getitem` / `setitem` / `delitem` | `x[k]`, `x[k] = v`, `del x[k]` | `__getitem__`, `__setitem__`, `__delitem__` |
| `call` | `x(...)` where the target is a plain name | `__call__` |
| `with` | `with x:` (`async with`) | `__enter__`/`__exit__` (`__aenter__`/`__aexit__`) |
| `binary` | `x + y` and the other binary operators | the operator's method on the left operand, the reflected one on the right (`__add__`/`__radd__`) |
| `unary` | `-x`, `+x`, `~x` | `__neg__`, `__pos__`, `__invert__` |

An operand that is not a dotted name (`x[0]` inside `print(x[0])`, a literal, a call result) produces no entry: the adapter could not type it anyway. Which of `methods` exists on the class is decided cross-file by the adapter, so the helper stays a per-file syntactic report.

## Tests

```
python -I -S -m unittest discover -s helpers/py/tests    # stdlib unittest
node --test "test/unit/helpers-py/br_ast.test.mjs"       # Node side, skips without python
```

Coverage: every C3 field, `qualname` rules for nested defs/classes, signature independence from
body and comments, decorator arguments, import levels/star/scope, all `dynamic` reasons, the
additive type facts (`annotations`, `containers`, `loops`, `viaSubscript`, `returns`/`yields`/
`returnAnnotation`), a file with a syntax error, a Latin-1 file with an encoding cookie, a UTF-8
BOM file, an empty file, a missing file, subdirectories and Windows separators, deterministic
bytes across processes, and non-zero exit on malformed stdin.

## Performance

Measured on the owner's machine (Windows 11, Python 3.13.14 via the Microsoft Store alias):

```
python -I -S helpers/py/br_ast.py < files.json > out.json   # 1000 files, 1.4 MB JSON output
```

| measurement | value |
|---|---|
| end-to-end, 1000 generated ~30-line files (3 runs) | 0.98 s / 1.22 s / 1.12 s |
| analysis only, in-process (3 runs) | 0.91 s / 1.02 s / 1.05 s |
| interpreter startup (`python -I -S -c pass`) | 0.08–0.10 s |

Generation: 1000 files under `E:/tmp/wp06perf/pkg/modNNN.py`, each with an `import` set, a
module-level `APIRouter()` assignment, a decorated function with defaults, a `getattr`, a loop and
a class with a `@property` and an `async def`, plus a `__main__` block; the request JSON was
`{"root": "E:/tmp/wp06perf", "files": [1000 paths]}`.

## Known limits

- Signature text is canonicalised by `ast.unparse`, so it depends on the running interpreter
  (same input on the same Python is byte-identical, but quotes inside forward-reference
  annotations are normalised, e.g. `x: "Foo"` becomes `x: 'Foo'`).
- `dynamic-call` is an addition to C3 (see above).
- Module-level means "not inside a class or def": assignments in a class body are not reported by
  `assigns` or by `localAssigns`.
- A `self.<attr>` binding proves a call only when every binding of that attribute in the class
  hierarchy names the same class; a property is followed only when its body is exactly one
  `return self.<attr>` (or `return Class`) and it takes no argument beyond `self`.
- `annotations` reports what is written, never what it means: `Optional[list[Item]]` and
  `list[Item] | None` are both reported as text, and the adapter decides that only the first is a
  provable container. A string annotation (`"Handler"`) is reported with its quotes.
- `loops` describes the iterable of a `for` statement, not the loop body: a `for` inside a
  comprehension, a `while` loop or an assignment in a loop body is not a loop fact.
- No cross-file work by design: imports are reported as written, never resolved to modules or
  symbols.
