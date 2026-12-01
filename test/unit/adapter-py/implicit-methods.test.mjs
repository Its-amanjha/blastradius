/**
 * Implicit protocol calls: Python runs methods the source never names.
 *
 *   repr(x) / f"{x!r}" / "%r" % x        -> __repr__
 *   str(x) / print(x) / "%s" % x / f"{x}" -> __format__, __str__, then __repr__
 *   x == y, x < y, ...                    -> __eq__, __lt__, ... (the right operand reflected)
 *   len(x), bool(x), if x                 -> __len__, __bool__ (falling back to __len__)
 *   for _ in x, list(x), item in x        -> __iter__, __contains__
 *   x[k], x[k] = v, del x[k]              -> __getitem__, __setitem__, __delitem__
 *   x(...) on an instance                 -> __call__
 *   with x:                               -> __enter__, __exit__
 *   x + y                                 -> __add__ (the right operand __radd__)
 *
 * An operand whose class is unknown gets no edge and no "Can't prove" line; a changed dunder the
 * run linked nowhere is listed under "Can't prove" instead of looking harmless.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import {
  makeContext,
  pythonFiles,
  pythonSkip,
  removeDir,
  tempDir,
  writeTree,
} from "./harness.mjs";

const skip = await pythonSkip();
const cleanups = [];
after(() => {
  for (const dir of cleanups) removeDir(dir);
});

function project(files) {
  const root = tempDir("br-py-implicit-");
  const cacheDir = tempDir("br-py-implicit-cache-");
  cleanups.push(root, cacheDir);
  writeTree(root, files);
  return { root, cacheDir, files: pythonFiles(root) };
}

const rows = (graph) => graph.edges.map((e) => `${e.from} -> ${e.to} (${e.kind} ${e.confidence})`);

async function symbolsOf(files, ctx) {
  await pythonAdapter.moduleGraph(files, ctx);
  return pythonAdapter.resolveUses([], files, ctx);
}

/** The class below defines `__str__`, `__repr__`, `__eq__`, `__len__`, `__iter__`, `__getitem__`, `__add__`. */
const CART = `class Cart:
    def __repr__(self) -> str:
        return "Cart"

    def __str__(self) -> str:
        return "cart"

    def __eq__(self, other) -> bool:
        return True

    def __len__(self) -> int:
        return 0

    def __iter__(self):
        return iter(())

    def __getitem__(self, key):
        return 1

    def __setitem__(self, key, value):
        return None

    def __delitem__(self, key):
        return None

    def __add__(self, other):
        return self

    def __call__(self, request):
        return request
`;

function withCart(body) {
  return { "shop/cart.py": CART, "shop/use.py": `from shop.cart import Cart\n\n\n${body}` };
}

test("implicit: repr(x), f-string !r and %r call __repr__", { skip }, async () => {
  const { files, root, cacheDir } = project(
    withCart(
      `def a(cart: Cart) -> str:
    return repr(cart)


def b(cart: Cart) -> str:
    return f"{cart!r}"


def c(cart: Cart) -> str:
    return "%r" % cart
`,
    ),
  );
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  for (const from of ["shop/use.py#a", "shop/use.py#b", "shop/use.py#c"]) {
    assert.ok(all.includes(`${from} -> shop/cart.py#Cart.__repr__ (calls inferred)`), all.join("\n"));
  }
});

test("implicit: str sites use __str__, and fall back to __repr__ when the class has none", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/cart.py": CART,
    "shop/plain.py": `class Plain:
    def __repr__(self) -> str:
        return "plain"
`,
    "shop/use.py": `from shop.cart import Cart
from shop.plain import Plain


def a(cart: Cart) -> str:
    return str(cart)


def b(cart: Cart) -> None:
    print(cart)


def c(cart: Cart) -> str:
    return "%s" % cart


def d(cart: Cart) -> str:
    return f"{cart}"


def e(plain: Plain) -> str:
    return str(plain)
`,
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  for (const from of ["shop/use.py#a", "shop/use.py#b", "shop/use.py#c", "shop/use.py#d"]) {
    assert.ok(all.includes(`${from} -> shop/cart.py#Cart.__str__ (calls inferred)`), all.join("\n"));
  }
  // Plain has no __str__: object.__str__ is __repr__.
  assert.ok(all.includes("shop/use.py#e -> shop/plain.py#Plain.__repr__ (calls inferred)"), all.join("\n"));
});

test("implicit: f-string and format() prefer a defined __format__", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/cart.py": `${CART}
    def __format__(self, spec: str) -> str:
        return "formatted"
`,
    "shop/use.py": `from shop.cart import Cart


def a(cart: Cart) -> str:
    return f"{cart}"


def b(cart: Cart) -> str:
    return format(cart)
`,
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  assert.ok(all.includes("shop/use.py#a -> shop/cart.py#Cart.__format__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#b -> shop/cart.py#Cart.__format__ (calls inferred)"), all.join("\n"));
  assert.ok(!all.includes("shop/use.py#a -> shop/cart.py#Cart.__str__"), all.join("\n"));
});

test("implicit: equality, comparison and operator sites use their dunder", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/cart.py": `${CART}
    def __lt__(self, other) -> bool:
        return True

    def __radd__(self, other):
        return self
`,
    "shop/use.py": `from shop.cart import Cart


def same(a: Cart, b: Cart) -> bool:
    return a == b


def less(a: Cart, b: Cart) -> bool:
    return a < b


def total(a: Cart, b: Cart) -> Cart:
    return a + b
`,
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  assert.ok(all.includes("shop/use.py#same -> shop/cart.py#Cart.__eq__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#less -> shop/cart.py#Cart.__lt__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#total -> shop/cart.py#Cart.__add__ (calls inferred)"), all.join("\n"));
  // The right operand of `a + b` runs `__radd__` on the other instance, not `__add__`.
  assert.deepEqual(
    graph.edges.filter((e) => e.to === "shop/cart.py#Cart.__radd__").map((e) => [e.from, e.line]),
    [["shop/use.py#total", 13]],
  );
});

test("implicit: len(x), bool(x) and `if x:` use __len__/__bool__, falling back to __len__", { skip }, async () => {
  const { files, root, cacheDir } = project(
    withCart(
      `def a(cart: Cart) -> int:
    return len(cart)


def b(cart: Cart) -> bool:
    return bool(cart)


def c(cart: Cart) -> bool:
    return not cart
`,
    ),
  );
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  for (const from of ["shop/use.py#a", "shop/use.py#b", "shop/use.py#c"]) {
    assert.ok(all.includes(`${from} -> shop/cart.py#Cart.__len__ (calls inferred)`), all.join("\n"));
  }
});

test("implicit: for, list() and `in` use __iter__ and __contains__", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/cart.py": `${CART}
    def __contains__(self, item) -> bool:
        return False
`,
    "shop/use.py": `from shop.cart import Cart


def a(cart: Cart) -> None:
    for item in cart:
        print(item)


def b(cart: Cart) -> list:
    return list(cart)


def c(cart: Cart) -> bool:
    return 1 in cart
`,
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  assert.ok(all.includes("shop/use.py#a -> shop/cart.py#Cart.__iter__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#b -> shop/cart.py#Cart.__iter__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#c -> shop/cart.py#Cart.__contains__ (calls inferred)"), all.join("\n"));
});

test("implicit: subscript reads, writes and deletes use __getitem__/__setitem__/__delitem__", { skip }, async () => {
  const { files, root, cacheDir } = project(
    withCart(
      `def a(cart: Cart) -> int:
    return cart["a"]


def b(cart: Cart) -> None:
    cart["a"] = 1


def c(cart: Cart) -> None:
    del cart["a"]
`,
    ),
  );
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  assert.ok(all.includes("shop/use.py#a -> shop/cart.py#Cart.__getitem__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#b -> shop/cart.py#Cart.__setitem__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#c -> shop/cart.py#Cart.__delitem__ (calls inferred)"), all.join("\n"));
});

test("implicit: an instance call runs __call__ and `with` runs __enter__/__exit__", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/cart.py": `${CART}
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False
`,
    "shop/use.py": `from shop.cart import Cart


def a(cart: Cart) -> object:
    return cart(1)


def b(cart: Cart) -> None:
    with cart:
        pass
`,
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  assert.ok(all.includes("shop/use.py#a -> shop/cart.py#Cart.__call__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#b -> shop/cart.py#Cart.__enter__ (calls inferred)"), all.join("\n"));
  assert.ok(all.includes("shop/use.py#b -> shop/cart.py#Cart.__exit__ (calls inferred)"), all.join("\n"));
});

test("implicit: a dunder inherited from a project base class is the target", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/base.py": `class Base:
    def __repr__(self) -> str:
        return "base"
`,
    "shop/cart.py": "from shop.base import Base\n\n\nclass Cart(Base):\n    pass\n",
    "shop/use.py": "from shop.cart import Cart\n\n\ndef show(cart: Cart) -> str:\n    return repr(cart)\n",
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  const all = rows(graph);
  assert.ok(all.includes("shop/use.py#show -> shop/base.py#Base.__repr__ (calls inferred)"), all.join("\n"));
});

test("implicit: an operand of unknown type gets no edge and no Can't prove line", { skip }, async () => {
  const { files, root, cacheDir } = project({
    "shop/cart.py": CART,
    "shop/use.py": `def a(thing) -> str:
    return str(thing)


def b(thing) -> str:
    return repr(thing)
`,
  });
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  assert.deepEqual(rows(graph).filter((row) => row.includes("shop/cart.py")), []);
  assert.deepEqual(graph.unverified, [], "a str(x) of unknown type is not noise");
});

test("implicit: a name this file rebinds is not the builtin", { skip }, async () => {
  const { files, root, cacheDir } = project(
    withCart(
      `def print(value):
    return value


def a(cart: Cart) -> None:
    print(cart)
`,
    ),
  );
  const graph = await symbolsOf(files, makeContext(root, cacheDir));
  assert.deepEqual(rows(graph).filter((row) => row.includes("Cart.__str__")), []);
});

test("implicit: a changed dunder nobody calls is listed under Can't prove", { skip }, async () => {
  const files = {
    "shop/cart.py": CART,
    "shop/use.py": "from shop.cart import Cart\n\n\ndef a(cart: Cart) -> int:\n    return len(cart)\n",
  };

  /** Change line `line` of the class and resolve the symbols that change reports. */
  async function resolveFor(line) {
    const built = project(files);
    const ctx = makeContext(built.root, built.cacheDir);
    await pythonAdapter.moduleGraph(built.files, ctx);
    const diff = { file: "shop/cart.py", status: "modified", hunks: [{ oldStart: line, oldLines: 1, newStart: line, newLines: 1 }] };
    ctx.diffs = [diff];
    const changed = await pythonAdapter.changedSymbols([diff], ctx);
    return pythonAdapter.resolveUses(changed.map((symbol) => symbol.id), built.files, ctx);
  }

  // `Cart.__len__` (line 11) is reached by `len(cart)`: a site exists, so there is nothing to say.
  const linked = await resolveFor(11);
  assert.ok(linked.edges.some((edge) => edge.to === "shop/cart.py#Cart.__len__"));
  assert.deepEqual(linked.unverified, []);

  // `Cart.__repr__` (line 2) is called only implicitly, and this project never does it.
  const unlinked = await resolveFor(2);
  assert.deepEqual(
    unlinked.unverified.map((u) => [u.file, u.line, u.reason]),
    [["shop/cart.py", 2, "Cart.__repr__ is called implicitly; sites can't be listed"]],
  );
});
