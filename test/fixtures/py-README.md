# Python fixtures (`py-*`) — what proves what

Answer key for the Python adapter (WP-04). Nothing here is generated: each file and each
`expected.json` was written by hand, then the line numbers were re-checked against the files.

Two fixtures:

| Fixture | Covers | Files |
|---|---|---|
| `py-basic/` | M3 (resolution rules, `Can't prove`, crash survival) | 18 `.py` files + `pyproject.toml` + `expected.json` |
| `py-checkout/` | M6 (route/task reach + risk), M7 (unittest selection) | 16 `.py` files + `pyproject.toml` + `expected.json` |

Both projects need **no install**. `fastapi`, `celery`, `django` and `pytest` appear only as
imported *names* in files nothing runs; `py-checkout/tests/*` is stdlib `unittest` only.

## M3 — Python adapter, `py-basic/`

| PRD M3 item (PRD §7.3, §9) | File:line | Expected |
|---|---|---|
| `src/` layout, `[project]` present (library, so `__all__` counts) | `py-basic/pyproject.toml:1` | package root is `src/shop` |
| `__init__.py` re-export | `py-basic/src/shop/__init__.py:7` | re-export of `calculate_total` |
| consumer importing `from shop import calculate_total` | `py-basic/src/app/main.py:3` (call at `:7`) | edge `run → cart.py#calculate_total`, **inferred** |
| relative import `from ..pricing import rate` | `py-basic/src/shop/api/dispatch.py:3` (call at `:7`) | edge `price_for → pricing.py#rate`, **resolved** |
| same-module call `from mod import fn` + `fn()` | `py-basic/src/shop/cart.py:3`, call at `:10` | edge `calculate_total → rate`, **resolved** |
| class method calling `self.other()` | `py-basic/src/shop/cart.py:27` | edge `Cart.persist → Cart.other`, **resolved** |
| class method calling `super().save()` | `py-basic/src/shop/cart.py:26` | edge `Cart.persist → storage.py#BaseStore.save`, **resolved** |
| class inheritance | `py-basic/src/shop/cart.py:13` | edge `Cart → BaseStore`, kind `extends`, **resolved** |
| conftest fixture matched by argument name (decided 2026-11-30) | `py-basic/tests/conftest.py:9`, used at `py-basic/tests/test_reports.py:4` | edge `test_x → conftest.py#cart_service`, **inferred** |
| fixture body's own transitive call | `py-basic/tests/conftest.py:11` | edge `cart_service → cart.py#calculate_total`, **resolved** |
| `getattr(obj, name)()` | `py-basic/src/shop/plugins.py:6` | `unverified`, reason contains `getattr`, **no edge** |
| `request.getfixturevalue(name)` | `py-basic/tests/test_dynamic.py:5` | `unverified`, reason contains `getfixturevalue`, **no edge** |
| fixture override (same name in two `conftest.py`) | `py-basic/tests/conftest.py:15` and `py-basic/tests/sub/conftest.py:7`, used at `py-basic/tests/sub/test_override.py:4` | `unverified`, reason contains `fixture override`, **no edge** |
| `__all__` public-API entry point | `py-basic/src/shop/__init__.py:9` | `entries`: `cart.py#calculate_total`, kind `public-api`, label `shop.calculate_total` |
| `if __name__ == "__main__"` entry point | `py-basic/src/app/main.py:10` | `run` is a CLI entry, so it ranks **high** in the scenario |
| run survives a syntax error (M1) | `py-basic/src/shop/broken.py:4` | file skipped with an `error`, run continues |
| path contains a space (M1) | `py-basic/src/shop/odd dir/report.py:7` | edge `headline → odd dir/text.py#shout`, **resolved** |
| Store-stub-only machine reports "python unavailable" + degraded | — | **not fixtureable**: it depends on the machine's interpreter resolution (PRD §7.3), not on a repo. Covered by adapter tests, not by a fixture. |

## M6/M7 — affected, risk and tests, `py-checkout/`

| PRD item (PRD §4.1 Python, §5.3, §9 M6/M7) | File:line | Expected |
|---|---|---|
| `calculateTotal ← placeOrder ← POST /api/checkout` equivalent | `py-checkout/shop/cart.py:4` ← `py-checkout/shop/api/orders.py:13` ← decorator at `py-checkout/shop/api/orders.py:10` | edge **resolved**; entry `POST /api/checkout`; scenario risk **high** |
| traced router assignment (`router = APIRouter()`) | `py-checkout/shop/api/orders.py:7` | `<x>` in `@<x>.post` traced to `APIRouter()` (FP: low) |
| Django `path()` view registration | `py-checkout/shop/urls.py:8`, view at `py-checkout/shop/views.py:6`, call at `:8` | edge **resolved**; entry kind `route` label `HTTP view /checkout/`; risk **high** |
| `@shared_task` entry point | `py-checkout/shop/tasks.py:8`, def at `:9`, call at `:11` | entry kind `task`; risk **high** |
| Celery `.delay()` by string name | `py-checkout/shop/tasks.py:17` | `unverified`, reason contains `celery`, **no edge** |
| proven caller with no entry point within 2 hops → `med` | `py-checkout/shop/reports.py:7` | scenario risk **med** |
| same identifier name elsewhere → `low` | `py-checkout/shop/legacy/totals.py:4` | scenario risk **low**, confidence `name-match` |
| framework names visible to entry detection | `py-checkout/pyproject.toml:7` | `dependencies = ["fastapi", "celery", "django"]`, none installed |
| unittest suite runs with the stdlib only | `py-checkout/tests/test_cart.py:8`, `py-checkout/tests/test_views.py:8` | `python -m unittest discover` → 3 tests, OK |
| tests reached through direct imports | `py-checkout/tests/test_cart.py:5`, `py-checkout/tests/test_views.py:5` | both files in the scenario's `tests` list, confidence `resolved` |
| run survives a syntax error (M1) | `py-checkout/shop/broken.py:4` | file skipped, run continues |
| path contains a space (C2) | `py-checkout/shop/odd dir/labels.py:4` | node only, no edges |

## Conventions used in both `expected.json` files

Written out here because C2 leaves them open.

1. **Symbol-level only.** `nodes` holds every function, class, method and test; `edges` holds every
   direct symbol-level edge between project files. File/module `imports` edges are **not** listed —
   C2's example is symbol-level, and every import in these fixtures is observable through the call
   edges it enables. Stdlib and third-party nodes (`pytest`, `fastapi`, `celery`, `django`,
   `unittest`) are never listed.
2. **Ids.** `<posix path>#<qualname>`, so `src/shop/cart.py#Cart.total` and
   `shop/tasks.py#send_receipt`. No dotted module names.
3. **`line`** on a node is the `def`/`class` line, not the decorator line. **`line`** on an edge is
   the line of the reference (the call site). Neither is in C2's example; both are added so the
   answer key can be line-checked. No C2 field was renamed or removed.
4. **`exported`** = the symbol's own name has no leading underscore **and** the file is not a test
   file and not a `conftest.py`. So `src/app/main.py#run` is `exported`, `tests/conftest.py#cart_service`
   is not.
5. **No `decorates` edges.** A route/task registration is reported through `entries` (id + kind +
   label), not as an edge. `@shared_task` also changes the node's `kind` to `task`.
6. **`reasonContains`** values are lowercase on purpose: C2 says the match is case-insensitive, and
   the adapter's own wording (PRD §4.1: "getattr() dispatch", "celery task resolved by string name",
   "fixture override") differs from ours in case and detail.
7. **Scenario risk** follows PRD §5.3 including the hop cap: `high` only when the nearest entry
   point is ≤ 2 proven hops away (0 = the node is itself an entry point), `med` for other nodes
   reached through proven edges only, `low` when a hop is `name-match`/`unknown`. `inferred` counts
   as proven (§5.3).
8. **Tests are not in `affected`.** Test nodes appear in `nodes` (kind `test`) and in the scenario's
   `tests` list, matching `test/samples/report-py.json`, which never lists a test file under
   `affected`.

## Line-number check (by hand)

Every node line, every edge line, every `unverified` line and every `file:line` in the tables above
was read back from the file with `grep -n` / `sed -n '<n>p'`. The rule used: a node line is the
declaration line of the id's own name, an edge line is the line where the callee appears.
