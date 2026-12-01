# robust-py-multi-root — per-package `src/` roots: silent misses and a wrong "resolved"

**Reproduces:** two problems that appear together in monorepos where each distribution has its
own source root (`api/src/…`, `sdk/src/…`):

1. an absolute namespace import (`from ns.trace import Tracer`) is not resolved and is **not**
   reported under "Can't prove";
2. a bare module name shared by two projects (`tests`) resolves to **whichever file sorted
   first**, and the edge is marked `resolved`.

Observed on a 1,420-file Python monorepo (opentelemetry-python, 852 Python files across six
`s*/src/opentelemetry/...` roots): `br map` produced 178 import edges, **all of them** pointing at
`codegen/opentelemetry-codegen-json/tests/__init__.py` — the wrong project — while the real
`from opentelemetry.trace import …` imports produced nothing.

## Layout

```
api/src/ns/trace/__init__.py   class Tracer: def start(self) -> 1
api/tests/__init__.py          VALUE = "api"
sdk/src/ns/sdk/__init__.py     from ns.trace import Tracer / class Provider(Tracer): …
sdk/tests/__init__.py          VALUE = "sdk" / def helper(): return VALUE
sdk/tests/test_one.py          from ns.sdk import Provider / from tests import helper …
```

Note: the two `tests/` packages belong to different projects; the `sdk` test must use the
`sdk` one.

## How to reproduce

```sh
cp -r test/fixtures/robust-py-multi-root /tmp/py-multiroot && cd /tmp/py-multiroot
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br map --json
sed -i 's/return 1/return 2/' api/src/ns/trace/__init__.py
br changed --json
```

## Expected

`from ns.trace import Tracer` in `sdk/src/ns/sdk/__init__.py` should reach
`api/src/ns/trace/__init__.py` (both need only their own `src/` root on the path, which is how
these distributions are installed). If the mapping cannot be proven, the site should be listed
under `unverified`. `from tests import helper` in `sdk/tests/test_one.py` must not be marked
`resolved` against `api/tests/__init__.py`.

## Actual

`br map --json`:

```json
{
  "edges": ["sdk/tests/test_one.py imports api/tests/__init__.py resolved"],
  "unverified": [],
  "warnings": []
}
```

The only edge in the repository is the wrong one, and it carries `resolved`. `br changed --json`
after editing `Tracer.start`:

```json
{
  "changed": ["api/src/ns/trace/__init__.py#Tracer.start"],
  "affected": [],
  "unverified": [],
  "stats": { "files": 5, "symbols": 2, "links": 1, "ms": 603, "testsTotal": 1, "testsTotalSource": "glob" },
  "warnings": []
}
```

```
1 file changed since HEAD
  api/src/ns/trace/__init__.py

Blast radius: 0 symbols across 0 files   [python]

Tests to run: 0 of 1

Can't prove (0)
```

The one collected test is `sdk/tests/test_one.py`, which imports `Provider` and calls
`Provider().start()`; it is neither selected nor explained.

## Why it matters

The same module name in two projects is normal (tests, `utils`, `version`). A false `resolved`
edge is worse than a missing one: it puts another project's files into the blast radius and into
the risk ranking with full confidence.
