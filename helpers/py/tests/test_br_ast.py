"""Tests for helpers/py/br_ast.py (stdlib unittest only).

Run with:  python -I -S -m unittest discover -s helpers/py/tests
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER_DIR = os.path.dirname(HERE)
HELPER = os.path.join(HELPER_DIR, "br_ast.py")
sys.path.insert(0, HELPER_DIR)

import br_ast  # noqa: E402  (path is fixed above on purpose)


def write(root, rel, text, encoding="utf-8"):
    path = os.path.join(root, *rel.split("/"))
    parent = os.path.dirname(path)
    if parent and not os.path.isdir(parent):
        os.makedirs(parent)
    with open(path, "wb") as handle:
        handle.write(text.encode(encoding))
    return path


def facts_of(source, rel="sample.py"):
    """Analyse one source string without touching the disk."""
    return br_ast.collect(source, rel)


def entry_of(root, rel):
    return br_ast.analyse_file(root, rel)


def by_qualname(decls):
    return dict((decl["qualname"], decl) for decl in decls)


def names(entries):
    return [entry.get("qualname") or entry.get("name") for entry in entries]


class DeclTests(unittest.TestCase):
    def test_kinds_and_qualnames(self):
        facts = facts_of(
            "async def top(): pass\n"
            "class Outer:\n"
            "    class Inner:\n"
            "        def method(self): pass\n"
            "    async def amethod(self): pass\n"
            "def outer():\n"
            "    def inner(): pass\n"
            "    class Local:\n"
            "        def deep(self): pass\n"
        )
        decls = by_qualname(facts["decls"])
        self.assertEqual(
            sorted(decls),
            sorted([
                "top",
                "Outer",
                "Outer.Inner",
                "Outer.Inner.method",
                "Outer.amethod",
                "outer",
                "outer.<locals>.inner",
                "outer.<locals>.Local",
                "outer.<locals>.Local.deep",
            ]),
        )
        self.assertEqual(decls["top"]["kind"], "async_function")
        self.assertEqual(decls["Outer"]["kind"], "class")
        self.assertEqual(decls["Outer.Inner"]["kind"], "class")
        self.assertEqual(decls["Outer.Inner.method"]["kind"], "method")
        self.assertEqual(decls["Outer.amethod"]["kind"], "method")
        self.assertEqual(decls["outer.<locals>.inner"]["kind"], "function")
        self.assertEqual(decls["outer.<locals>.Local.deep"]["kind"], "method")
        self.assertEqual(decls["Outer.Inner.method"]["params"], ["self"])

    def test_param_annotations_are_dotted_text(self):
        facts = facts_of("def f(a, b: Box, c: t.Any = None, *rest: int, **kw: str) -> None:\n    pass\n")
        self.assertEqual(facts["decls"][0]["paramAnnotations"], {"b": "Box", "c": "t.Any", "rest": "int", "kw": "str"})

    def test_lines_and_endlines(self):
        facts = facts_of("def f():\n    return 1\n")
        decl = facts["decls"][0]
        self.assertEqual((decl["line"], decl["endLine"]), (1, 2))

    def test_signature_is_body_and_comment_independent(self):
        one = facts_of("def f(a, b=1, *args, c: int = 2, **kw) -> str:\n    return a\n")
        two = facts_of(
            "def f(\n"
            "        a,  # a comment\n"
            "        b=1,\n"
            "        *args,\n"
            "        c: int = 2,\n"
            "        **kw,\n"
            ") -> str:\n"
            "    x = 1\n"
            "    return repr(x)\n"
        )
        self.assertEqual(one["decls"][0]["signature"], two["decls"][0]["signature"])
        self.assertEqual(one["decls"][0]["signature"], "f(a, b=1, *args, c: int=2, **kw) -> str")

    def test_signature_changes_with_default(self):
        one = facts_of("def f(a=1): pass\n")
        two = facts_of("def f(a=2): pass\n")
        self.assertNotEqual(one["decls"][0]["signature"], two["decls"][0]["signature"])

    def test_class_bases_and_signature(self):
        facts = facts_of("class Cart(abc.ABC, Base, metaclass=Meta):\n    pass\n")
        decl = facts["decls"][0]
        self.assertEqual(decl["bases"], ["abc.ABC", "Base"])
        self.assertEqual(decl["signature"], "Cart(abc.ABC, Base)")

    def test_decorators_and_decorator_args(self):
        facts = facts_of(
            "class C:\n"
            "    @property\n"
            "    def total(self): pass\n"
            "    @router.post('/api/checkout')\n"
            "    async def checkout(self): pass\n"
            "    @app.task('queue')\n"
            "    def job(): pass\n"
            "    @app.task(bind=True)\n"
            "    def kwjob(): pass\n"
        )
        decls = by_qualname(facts["decls"])
        self.assertEqual(decls["C.total"]["decorators"], ["property"])
        self.assertEqual(decls["C.total"]["decoratorArgs"], {})
        self.assertEqual(decls["C.checkout"]["decorators"], ["router.post"])
        self.assertEqual(decls["C.checkout"]["decoratorArgs"], {"router.post": "/api/checkout"})
        self.assertEqual(decls["C.job"]["decorators"], ["app.task"])
        self.assertEqual(decls["C.job"]["decoratorArgs"], {"app.task": "queue"})
        # keyword-only arguments are not "the first positional string argument"
        self.assertEqual(decls["C.kwjob"]["decoratorArgs"], {})

    def test_returned_names_are_dotted_text(self):
        facts = facts_of(
            "class Owner:\n"
            "    @property\n"
            "    def table(self):\n"
            "        return self._table\n"
            "\n"
            "    def outer(self, flag):\n"
            "        def inner():\n"
            "            return Nested\n"
            "        if flag:\n"
            "            return Store\n"
            "        return 1\n"
        )
        decls = by_qualname(facts["decls"])
        self.assertEqual(decls["Owner.table"]["returns"], ["self._table"])
        # a nested def returns to its own caller; a non-dotted value is not reported
        self.assertEqual(decls["Owner.outer"]["returns"], ["Store"])
        self.assertEqual(decls["Owner.outer.<locals>.inner"]["returns"], ["Nested"])
        self.assertEqual(decls["Owner"]["returns"], [])


class ExtensionTests(unittest.TestCase):
    """Additive fields beyond C3: call args/keywords, __all__ line, decorator keywords."""

    def test_call_args_and_keywords(self):
        facts = facts_of("path('checkout/', view, name='checkout')\n")
        call = facts["calls"][0]
        self.assertEqual(call["callee"], "path")
        self.assertEqual(call["args"][0], {"text": "checkout/", "str": "checkout/"})
        self.assertEqual(call["args"][1], {"text": "view", "dotted": "view"})
        self.assertEqual(call["keywords"], {"name": {"text": "checkout", "str": "checkout"}})

    def test_decorator_keywords(self):
        facts = facts_of("@pytest.fixture(params=[1, 2])\ndef f(): pass\n")
        self.assertEqual(facts["decls"][0]["decorators"], ["pytest.fixture"])
        self.assertEqual(facts["decls"][0]["decoratorKeywords"], {"pytest.fixture": ["params"]})

    def test_dunder_all_line(self):
        facts = facts_of("x = 1\n__all__ = ['a']\n")
        self.assertEqual(facts["dunderAllLine"], 2)
        self.assertIsNone(facts_of("x = 1\n")["dunderAllLine"])

    def test_sources_override_disk(self):
        with tempfile.TemporaryDirectory() as root:
            write(root, "mod.py", "def on_disk(): pass\n")
            entry = br_ast.analyse_file(root, "mod.py", {"mod.py": "def from_stdin(): pass\n"})
            self.assertEqual(entry["decls"][0]["name"], "from_stdin")
            # A missing file is fine when the text is supplied.
            entry = br_ast.analyse_file(root, "gone.py", {"gone.py": "def ghost(): pass\n"})
            self.assertIsNone(entry["error"])
            self.assertEqual(entry["decls"][0]["name"], "ghost")
            # Broken override text still produces an error object, not an exception.
            entry = br_ast.analyse_file(root, "mod.py", {"mod.py": "def broken(:\n"})
            self.assertEqual(entry["error"]["line"], 1)

    def test_sources_over_stdin(self):
        payload = json.dumps({
            "root": HELPER_DIR,
            "files": ["virtual.py"],
            "sources": {"virtual.py": "class V:\n    def m(self): pass\n"},
        }).encode("utf-8")
        result = subprocess.run(
            [sys.executable, "-I", "-S", HELPER], input=payload,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))
        document = json.loads(result.stdout.decode("utf-8"))
        entry = document["files"][0]
        self.assertIsNone(entry["error"])
        self.assertEqual(entry["decls"][1]["qualname"], "V.m")

    def test_main_block_line_and_calls(self):
        facts = facts_of(
            "def run():\n"
            "    return 1\n"
            "\n"
            "\n"
            "if __name__ == '__main__':\n"
            "    run()\n"
            "\n"
            "def after():\n"
            "    return 2\n"
        )
        self.assertTrue(facts["mainBlock"])
        self.assertEqual(facts["mainBlockLine"], 5)
        main_calls = [c for c in facts["calls"] if c.get("inMainBlock")]
        self.assertEqual([(c["line"], c["callee"]) for c in main_calls], [(6, "run")])
        self.assertIsNone(facts_of("x = 1\n")["mainBlockLine"])

    def test_bad_sources_shape_exits_nonzero(self):
        payload = json.dumps({"root": ".", "files": [], "sources": {"x.py": 3}}).encode("utf-8")
        result = subprocess.run([sys.executable, "-I", "-S", HELPER], input=payload,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertNotEqual(result.returncode, 0)


class ImportTests(unittest.TestCase):
    def test_fields(self):
        facts = facts_of(
            "import os, json as j\n"
            "from . import helpers\n"
            "from ..pkg.mod import rate as r, tax\n"
            "from x import *\n"
        )
        imports = facts["imports"]
        self.assertEqual(imports[0]["module"], "os")
        self.assertEqual(imports[0]["names"], [{"name": "os", "asname": None}])
        self.assertEqual(imports[1]["names"], [{"name": "json", "asname": "j"}])
        self.assertEqual((imports[2]["module"], imports[2]["level"]), (None, 1))
        self.assertEqual(imports[2]["names"], [{"name": "helpers", "asname": None}])
        self.assertEqual((imports[3]["module"], imports[3]["level"]), ("pkg.mod", 2))
        self.assertEqual(
            imports[3]["names"],
            [{"name": "rate", "asname": "r"}, {"name": "tax", "asname": None}],
        )
        self.assertTrue(imports[4]["star"])
        self.assertEqual(imports[4]["names"], [])
        for entry in imports:
            self.assertEqual(entry["scope"], "module")

    def test_scopes(self):
        facts = facts_of(
            "try:\n"
            "    import a\n"
            "except ImportError:\n"
            "    import b\n"
            "if True:\n"
            "    import c\n"
            "def f():\n"
            "    import d\n"
            "try:\n"
            "    def g():\n"
            "        import e\n"
            "except Exception:\n"
            "    pass\n"
        )
        scopes = dict((entry["line"], entry["scope"]) for entry in facts["imports"])
        self.assertEqual(scopes[2], "try")
        self.assertEqual(scopes[4], "try")
        self.assertEqual(scopes[6], "if")
        self.assertEqual(scopes[8], "function")
        self.assertEqual(scopes[11], "function")

    def test_star_import_is_dynamic(self):
        facts = facts_of("from x import *\n")
        self.assertEqual([d["reason"] for d in facts["dynamic"]], ["star-import"])


class CallTests(unittest.TestCase):
    def test_callee_text_and_scope(self):
        facts = facts_of(
            "mod.fn()\n"
            "class Cart:\n"
            "    def total(self):\n"
            "        self.save()\n"
            "        super().x()\n"
            "        calculate_total(1)\n"
        )
        calls = [(call["line"], call["scope"], call["callee"]) for call in facts["calls"]]
        self.assertIn((1, "<module>", "mod.fn"), calls)
        self.assertIn((4, "Cart.total", "self.save"), calls)
        self.assertIn((5, "Cart.total", "super.x"), calls)
        self.assertIn((5, "Cart.total", "super"), calls)
        self.assertIn((6, "Cart.total", "calculate_total"), calls)

    def test_nondotted_callee_is_null_and_dynamic(self):
        facts = facts_of("def f():\n    handlers[key]()\n")
        self.assertEqual(facts["calls"][0]["callee"], None)
        self.assertEqual(facts["calls"][0]["scope"], "f")
        self.assertIn("subscript-call", [d["reason"] for d in facts["dynamic"]])

    def test_subscript_reads_are_listed_with_their_target(self):
        facts = facts_of(
            "_default = Store()\n"
            "def read(key):\n"
            "    return _default[key]\n"
        )
        self.assertEqual(
            [(s["line"], s["scope"], s["target"]) for s in facts["subscripts"]],
            [(3, "read", "_default")],
        )

    def test_subscript_writes_are_not_getitem_reads(self):
        facts = facts_of("def put(store, key):\n    store[key] = 1\n    return store[key]\n")
        self.assertEqual([(s["line"], s["target"]) for s in facts["subscripts"]], [(3, "store")])

    def test_decorator_calls_are_module_scope(self):
        facts = facts_of("@app.route('/x')\ndef handler(): pass\n")
        calls = [(c["line"], c["scope"], c["callee"]) for c in facts["calls"]]
        self.assertIn((1, "<module>", "app.route"), calls)


class AssignTests(unittest.TestCase):
    def test_module_level_call_assigns(self):
        facts = facts_of(
            "router = APIRouter()\n"
            "app = Flask(__name__)\n"
            "x = 1\n"
            "class C:\n"
            "    inner = Factory()\n"
            "def f():\n"
            "    local = Factory()\n"
        )
        self.assertEqual(
            facts["assigns"],
            [
                {"line": 1, "name": "router", "value": "APIRouter"},
                {"line": 2, "name": "app", "value": "Flask"},
            ],
        )


class LocalAssignTests(unittest.TestCase):
    """Function-local and `self.<attr>` bindings (additive field `localAssigns`)."""

    def test_local_bindings_carry_their_scope(self):
        facts = facts_of(
            "def handle(code):\n"                 # 1
            "    obj = Response(code)\n"          # 2
            "    other: Response = pack.Response()\n"  # 3
            "    return obj, other\n"
            "\n"
            "class App:\n"                        # 6
            "    def __init__(self):\n"           # 7
            "        self.router = UrlDispatcher()\n"  # 8
        )
        self.assertEqual(
            [(a["line"], a["scope"], a["name"], a["value"], a["branch"]) for a in facts["localAssigns"]],
            [
                (2, "handle", "obj", "Response", False),
                (3, "handle", "other", "pack.Response", False),
                (8, "App.__init__", "self.router", "UrlDispatcher", False),
            ],
        )

    def test_a_value_that_is_not_a_direct_call_is_null(self):
        facts = facts_of(
            "def f(items, make):\n"
            "    a = 1\n"
            "    b = items[0]\n"
            "    c = make()\n"
            "    d: Response\n"
            "    e = None\n"
        )
        self.assertEqual(
            [(a["name"], a["value"]) for a in facts["localAssigns"]],
            [("a", None), ("b", None), ("c", "make"), ("e", None)],
        )

    def test_branch_bindings_are_flagged(self):
        facts = facts_of(
            "def f(flag, items):\n"                  # 1
            "    if flag:\n"                          # 2
            "        obj = A()\n"                     # 3
            "    for item in items:\n"                # 4
            "        box = B()\n"                     # 5
            "    try:\n"                             # 6
            "        opt = C()\n"                     # 7
            "    except Exception:\n"                  # 8
            "        opt = D()\n"                     # 9
            "    while flag:\n"                       # 10
            "        loop = E()\n"                    # 11
            "    plain = F()\n"                       # 12
        )
        self.assertEqual(
            [(a["name"], a["branch"]) for a in facts["localAssigns"]],
            [("obj", True), ("box", True), ("opt", True), ("opt", True), ("loop", True), ("plain", False)],
        )

    def test_class_body_bindings_are_not_local_bindings(self):
        facts = facts_of("class C:\n    inner = Factory()\n\n    def m(self):\n        self.x = Factory()\n")
        self.assertEqual([(a["scope"], a["name"]) for a in facts["localAssigns"]], [("C.m", "self.x")])

    def test_module_assigns_keep_their_documented_shape(self):
        facts = facts_of("router = APIRouter()\ndef f():\n    local = Factory()\n")
        self.assertEqual(facts["assigns"], [{"line": 1, "name": "router", "value": "APIRouter"}])


class TypeFactTests(unittest.TestCase):
    """Additive type facts: annotations, literal containers and `for` targets."""

    def test_annotations_of_parameters_locals_and_attributes(self):
        facts = facts_of(
            "TABLE: dict[str, Handler] = {}\n"                        # 1 module
            "\n"                                                       # 2
            "\n"                                                       # 3
            "class Registry:\n"                                        # 4
            "    handlers: dict[str, Handler] = {}\n"                  # 5 class body
            "\n"                                                       # 6
            "    def dispatch(self, key: str) -> None:\n"               # 7
            "        self.table: dict[str, Handler] = {}\n"            # 8 attribute
            "        local: list[Item] = []\n"                          # 9 local
        )
        self.assertEqual(
            [(a["line"], a["scope"], a["name"], a["text"]) for a in facts["annotations"]],
            [
                (1, "<module>", "TABLE", "dict[str, Handler]"),
                (5, "Registry", "handlers", "dict[str, Handler]"),
                (7, "Registry.dispatch", "key", "str"),
                (8, "Registry.dispatch", "self.table", "dict[str, Handler]"),
                (9, "Registry.dispatch", "local", "list[Item]"),
            ],
        )

    def test_a_bare_attribute_annotation_is_a_type_fact(self):
        facts = facts_of("class C:\n    def m(self):\n        self.x: Handler\n")
        self.assertEqual([(a["name"], a["text"]) for a in facts["annotations"]], [("self.x", "Handler")])

    def test_literal_containers_of_calls(self):
        facts = facts_of(
            "HANDLERS = {'a': A(), 'b': A()}\n"                       # 1
            "ITEMS = [A(), B()]\n"                                     # 2
            "PAIR = (A(),)\n"                                          # 3
            "EMPTY = {}\n"                                             # 4
            "MIXED = {'a': A(), 'b': make()}\n"                        # 5
            "SPREAD = {**other, 'a': A()}\n"                           # 6
            "\n"                                                       # 7
            "\n"                                                       # 8
            "def f():\n"                                               # 9
            "    local = [A(), A()]\n"                                 # 10
        )
        self.assertEqual(
            [(c["line"], c["scope"], c["name"], c["kind"], c["elements"]) for c in facts["containers"]],
            [
                (1, "<module>", "HANDLERS", "dict", ["A", "A"]),
                (2, "<module>", "ITEMS", "list", ["A", "B"]),
                (3, "<module>", "PAIR", "tuple", ["A"]),
                # every element is a call, so the fact is reported; whether they name one class is
                # the adapter's decision (`make()` names no declaration, so nothing is proven)
                (5, "<module>", "MIXED", "dict", ["A", "make"]),
                (10, "f", "local", "list", ["A", "A"]),
            ],
        )

    def test_loop_targets_and_their_roles(self):
        source = (
            "def f(items, table, first, second, rows):\n"              # 1
            "    for item in items:\n"                                 # 2
            "        item.stop()\n"                                    # 3
            "    for key, value in table.items():\n"                   # 4
            "        value.run()\n"                                    # 5
            "    for value in table.values():\n"                       # 6
            "        value.run()\n"                                    # 7
            "    for name in table.keys():\n"                          # 8
            "        name.strip()\n"                                   # 9
            "    for index, item in enumerate(items):\n"               # 10
            "        item.stop()\n"                                    # 11
            "    for a, b in zip(first, second):\n"                     # 12
            "        b.run()\n"                                        # 13
            "    for x, y in rows:\n"                                  # 14
            "        x.run()\n"                                        # 15
        )
        facts = facts_of(source)
        self.assertEqual(
            [(loop["line"], loop["name"], loop["iterable"], loop["role"], loop["index"]) for loop in facts["loops"]],
            [
                (2, "item", "items", "element", None),
                (4, "key", "table", "key", 0),
                (4, "value", "table", "value", 1),
                (6, "value", "table", "value", None),
                (8, "name", "table", "key", None),
                (10, "item", "items", "element", 1),
                (12, "a", "first", "element", 0),
                (12, "b", "second", "element", 1),
            ],
        )

    def test_subscript_receiver_of_a_call(self):
        facts = facts_of(
            "def f(handlers, key, name):\n"
            "    handlers[key].run()\n"
            "    self.handlers[name].stop()\n"
            "    handlers[0][name].go()\n"
            "    handlers[key]()\n"
        )
        with_via = [(c["line"], c.get("viaSubscript")) for c in facts["calls"] if c.get("viaSubscript")]
        self.assertEqual(
            with_via,
            [
                (2, {"base": "handlers", "members": ["run"], "index": {"text": "key", "dotted": "key"}, "subscripts": 1}),
                (3, {"base": "self.handlers", "members": ["stop"], "index": {"text": "name", "dotted": "name"}, "subscripts": 1}),
            ],
        )
        # A subscript receiver never becomes a callee: every one of these stays `callee: null`
        # (C3), and `handlers[key]()` has no member at all, so it stays a computed call target.
        self.assertEqual([c["line"] for c in facts["calls"] if c["callee"] is None], [2, 3, 4, 5])
        # A nested subscript (`handlers[0][name]`) stays a computed target, and so does a call on
        # the subscript itself; neither is given a shape the adapter could resolve.
        self.assertEqual([(d["line"], d["reason"]) for d in facts["dynamic"]],
                         [(4, "dynamic-call"), (5, "subscript-call")])

    def test_return_annotation_and_yields(self):
        facts = facts_of(
            "@pytest.fixture\n"
            "def client() -> Client:\n"
            "    yield Session()\n"
            "    return Client()\n"
        )
        decl = facts["decls"][0]
        self.assertEqual(decl["returnAnnotation"], "Client")
        self.assertEqual(decl["yields"], ["Session"])
        self.assertEqual(decl["returns"], ["Client"])

    def test_a_returned_call_reports_its_callee(self):
        facts = facts_of("def f():\n    return TestClient(app)\n")
        self.assertEqual(facts["decls"][0]["returns"], ["TestClient"])


class DunderAndMainTests(unittest.TestCase):
    def test_dunder_all(self):
        facts = facts_of(
            "__all__ = ['a', 'b']\n"
            "__all__ += ('c',)\n"
        )
        self.assertEqual(facts["dunderAll"], ["a", "b", "c"])

    def test_dunder_all_literal_flag(self):
        # A written-out list or tuple can be read; a computed one cannot.
        self.assertTrue(facts_of("__all__ = ['a']\n")["dunderAllLiteral"])
        self.assertTrue(facts_of("__all__ = ('b',) + ('c',)\n")["dunderAllLiteral"])
        self.assertFalse(facts_of("__all__ = [n for n in dir()]\n")["dunderAllLiteral"])
        self.assertFalse(facts_of("__all__ = mod.ALL\n")["dunderAllLiteral"])
        self.assertIsNone(facts_of("x = 1\n")["dunderAllLiteral"])

    def test_main_block(self):
        self.assertTrue(facts_of("if __name__ == '__main__':\n    main()\n")["mainBlock"])
        self.assertFalse(facts_of("if __name__ == 'x':\n    main()\n")["mainBlock"])
        self.assertFalse(facts_of("def f():\n    if __name__ == '__main__': pass\n")["mainBlock"])


class DynamicTests(unittest.TestCase):
    def test_all_reasons(self):
        source = (
            "getattr(obj, 'go')()\n"                                   # 1 getattr
            "globals()['x']()\n"                                       # 2 globals-subscript + subscript-call
            "importlib.import_module(name)\n"                          # 3 importlib-var
            "importlib.import_module('fixed')\n"                       # 4 literal: not dynamic
            "request.getfixturevalue('db')\n"                          # 5 getfixturevalue
            "table[key]()\n"                                           # 6 subscript-call
            "exec('1')\n"                                              # 7 exec-eval
            "eval('1')\n"                                              # 8 exec-eval
        )
        facts = facts_of(source)
        got = sorted((d["line"], d["reason"]) for d in facts["dynamic"])
        self.assertEqual(
            got,
            [
                (1, "getattr"),
                (2, "globals-subscript"),
                (2, "subscript-call"),
                (3, "importlib-var"),
                (5, "getfixturevalue"),
                (6, "subscript-call"),
                (7, "exec-eval"),
                (8, "exec-eval"),
            ],
        )
        self.assertEqual(facts["calls"][0]["callee"], None)  # getattr(...)()

    def test_scope_recorded(self):
        facts = facts_of("def f():\n    eval('1')\n")
        self.assertEqual(facts["dynamic"][0]["scope"], "f")


class ImplicitSiteTests(unittest.TestCase):
    """Sites that run a protocol method the source never names (additive field `implicit`)."""

    def sites(self, source):
        return [(s["kind"], s["operand"], s["methods"]) for s in facts_of(source)["implicit"]]

    def test_repr_and_str_sites(self):
        facts = facts_of(
            "def f(x):\n"                 # 1
            "    repr(x)\n"                # 2
            "    str(x)\n"                 # 3
            "    print(x)\n"               # 4
            '    print("%r" % x)\n'       # 5
            '    print("%s" % x)\n'       # 6
            '    y = f"{x!r}"\n'           # 7
            '    z = f"{x}"\n'             # 8
            "    format(x)\n"              # 9
        )
        self.assertEqual(
            [(s["line"], s["kind"], s["methods"]) for s in facts["implicit"]],
            [
                (2, "builtin", ["__repr__"]),
                (3, "builtin", ["__str__", "__repr__"]),
                (4, "builtin", ["__str__", "__repr__"]),
                (5, "str", ["__repr__"]),
                (6, "str", ["__str__", "__repr__"]),
                (7, "format", ["__repr__"]),
                (8, "format", ["__format__", "__str__", "__repr__"]),
                (9, "builtin", ["__format__", "__str__", "__repr__"]),
            ],
        )
        self.assertEqual([s.get("name") for s in facts["implicit"]][:3], ["repr", "str", "print"])

    def test_operator_sites_and_reflected_operands(self):
        facts = facts_of(
            "def f(a, b):\n"               # 1
            "    return a == b, a < b, a + b, -a\n"  # 2
        )
        self.assertEqual(
            [(s["kind"], s["operand"], s["methods"][0]) for s in facts["implicit"]],
            [
                ("compare", "a", "__eq__"),
                ("compare", "b", "__eq__"),
                ("compare", "a", "__lt__"),
                ("compare", "b", "__gt__"),   # the reflected comparison method
                ("binary", "a", "__add__"),
                ("binary", "b", "__radd__"),  # the reflected operator method
                ("unary", "a", "__neg__"),
            ],
        )

    def test_protocol_sites(self):
        facts = facts_of(
            "def f(x):\n"                            # 1
            "    if x and not x:\n"                  # 2
            "        pass\n"
            "    for item in x:\n"                   # 4
            "        pass\n"
            "    a = x[1]\n"                         # 6
            "    x[1] = 2\n"                         # 7
            "    del x[1]\n"                         # 8
            "    x(1)\n"                             # 9
            "    with x:\n"                          # 10
            "        pass\n"
            "    return [y for y in x], 1 in x\n"    # 12
        )
        self.assertEqual(
            [(s["line"], s["kind"], s["operand"], s["methods"][0]) for s in facts["implicit"]],
            [
                (2, "truth", "x", "__bool__"),
                (2, "truth", "x", "__bool__"),
                (4, "iter", "x", "__iter__"),
                (6, "getitem", "x", "__getitem__"),
                (7, "setitem", "x", "__setitem__"),
                (8, "delitem", "x", "__delitem__"),
                (9, "call", "x", "__call__"),
                (10, "with", "x", "__enter__"),
                (10, "with", "x", "__exit__"),
                # The comprehension is on line 12; its iterable is `x`.
                (12, "iter", "x", "__iter__"),
                (12, "contains", "x", "__contains__"),
            ],
        )
        self.assertEqual(facts["implicit"][9]["methods"], ["__iter__"])
        self.assertEqual(facts["implicit"][10]["methods"], ["__contains__", "__iter__"])

    def test_operands_that_are_not_dotted_names_are_not_listed(self):
        facts = facts_of(
            "def f(items):\n"
            '    print(items[0], make(), "literal")\n'
            "    return [x + 1 for x in items]\n"
        )
        # `items[0]` reads through `items` (the adapter ignores it when `items` has no class),
        # a literal is an expression nothing could type, `make()` may be an instance call and the
        # comprehension reads through `items`.
        self.assertEqual(
            [(s["line"], s["kind"], s["operand"]) for s in facts["implicit"]],
            [(2, "getitem", "items"), (2, "call", "make"), (3, "binary", "x"), (3, "iter", "items")],
        )

    def test_scope_is_the_enclosing_declaration(self):
        facts = facts_of("class C:\n    def m(self, other):\n        return self == other\n")
        self.assertEqual([(s["scope"], s["line"]) for s in facts["implicit"]], [("C.m", 3), ("C.m", 3)])


class FileTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def test_syntax_error(self):
        write(self.root, "bad.py", "def broken(:\n")
        entry = entry_of(self.root, "bad.py")
        self.assertEqual(entry["file"], "bad.py")
        self.assertIsNotNone(entry["error"])
        self.assertEqual(entry["error"]["line"], 1)
        self.assertTrue(entry["error"]["msg"])
        for key in ("decls", "imports", "calls", "assigns", "localAssigns", "annotations", "containers", "loops", "dunderAll", "dynamic"):
            self.assertEqual(entry[key], [], key)
        self.assertFalse(entry["mainBlock"])

    def test_non_utf8_with_encoding_cookie(self):
        write(self.root, "latin.py", "# -*- coding: latin-1 -*-\ndef caf\u00e9():\n    return 1\n", "latin-1")
        entry = entry_of(self.root, "latin.py")
        self.assertIsNone(entry["error"])
        self.assertEqual(entry["decls"][0]["name"], "caf\u00e9")

    def test_bom(self):
        with open(os.path.join(self.root, "bom.py"), "wb") as handle:
            handle.write(b"\xef\xbb\xbfx = 1\n")
        self.assertIsNone(entry_of(self.root, "bom.py")["error"])

    def test_empty_file(self):
        write(self.root, "empty.py", "")
        entry = entry_of(self.root, "empty.py")
        self.assertIsNone(entry["error"])
        self.assertEqual(entry["decls"], [])
        self.assertEqual(entry["calls"], [])
        self.assertFalse(entry["mainBlock"])

    def test_missing_file(self):
        entry = entry_of(self.root, "nope.py")
        self.assertIsNotNone(entry["error"])
        self.assertIn("could not read file", entry["error"]["msg"])

    def test_subdirectory_and_windows_separators(self):
        write(self.root, "pkg/mod.py", "x = 1\n")
        entry = entry_of(self.root, "pkg\\mod.py")
        self.assertEqual(entry["file"], "pkg/mod.py")
        self.assertIsNone(entry["error"])


class ProcessTests(unittest.TestCase):
    """The real invocation: <python> -I -S br_ast.py, JSON on stdin."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        write(self.root, "a/one.py", "import b\n\n\ndef run():\n    return b.f()\n")
        write(self.root, "b.py", "def f():\n    return 1\n")
        write(self.root, "bad.py", "def broken(:\n")
        write(self.root, "empty.py", "")

    def tearDown(self):
        self._tmp.cleanup()

    def run_helper(self, payload):
        return subprocess.run(
            [sys.executable, "-I", "-S", HELPER],
            input=payload,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def request(self, files):
        return json.dumps({"root": self.root, "files": files}).encode("utf-8")

    def test_document_shape(self):
        result = self.run_helper(self.request(["a/one.py", "b.py", "bad.py", "empty.py"]))
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))
        document = json.loads(result.stdout.decode("utf-8"))
        self.assertEqual(document["helper"], "br_ast")
        self.assertEqual(document["version"], br_ast.VERSION)
        self.assertRegex(document["python"], r"^\d+\.\d+\.\d+$")
        self.assertEqual(
            [entry["file"] for entry in document["files"]],
            ["a/one.py", "b.py", "bad.py", "empty.py"],
        )
        first = document["files"][0]
        self.assertEqual(first["decls"][0]["qualname"], "run")
        self.assertEqual(first["imports"][0]["module"], "b")
        self.assertEqual(first["calls"][0]["callee"], "b.f")
        self.assertEqual(first["localAssigns"], [])
        self.assertIsNotNone(document["files"][2]["error"])

    def test_deterministic_bytes(self):
        payload = self.request(["a/one.py", "b.py", "bad.py", "empty.py"])
        one = self.run_helper(payload)
        two = self.run_helper(payload)
        self.assertEqual(one.stdout, two.stdout)

    def test_lone_surrogate_in_string_argument_survives_the_json_pipe(self):
        write(self.root, "surrogate.py", "inspect_value('\\udcff')\n")
        result = self.run_helper(self.request(["surrogate.py", "b.py"]))
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))
        entries = json.loads(result.stdout.decode("utf-8"))["files"]
        self.assertEqual(entries[1]["calls"][0]["args"][0]["str"], "\udcff")

    def test_duplicate_and_unsorted_files_are_normalised(self):
        result = self.run_helper(self.request(["b.py", "a/one.py", "b.py"]))
        document = json.loads(result.stdout.decode("utf-8"))
        self.assertEqual([entry["file"] for entry in document["files"]], ["a/one.py", "b.py"])

    def test_malformed_stdin_exits_nonzero(self):
        result = self.run_helper(b"{not json")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"invalid stdin JSON", result.stderr)

    def test_bad_root_type_exits_nonzero(self):
        result = self.run_helper(json.dumps({"root": 1, "files": []}).encode("utf-8"))
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
