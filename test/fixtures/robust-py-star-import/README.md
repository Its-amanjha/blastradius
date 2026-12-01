# robust-py-star-import — `from x import *` silently breaks inheritance

**Reproduces:** a wildcard import hides every symbol it brings in. A subclass built on a
star-imported base gets no `extends` link, so changing the base reports an empty blast radius and
nothing under "Can't prove". Observed on a 1,584-file Django project (django-oscar), where
`catalogue/models.py` does `from oscar.apps.catalogue.abstract_models import *` and then defines
`class Product(AbstractProduct)`: editing `AbstractProduct` reported `"affected": []` with no
warning.

## Layout

```
base.py     class Base: def hello(self) -> 1
models.py   from base import *   /   class Child(Base): pass
app.py      from models import Child   /   def use(child): return child.hello()
```

## How to reproduce

```sh
cp -r test/fixtures/robust-py-star-import /tmp/py-star && cd /tmp/py-star
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br map --json
sed -i 's/return 1/return 2/' base.py
br changed --json
```

## Expected

`models.py` imports `base.py`, so `Child` can be resolved to `Base` and the graph should contain
`models.py#Child extends base.py#Base` (the same fixture with `from base import Base` does produce
that edge). If the wildcard import is not followed, it belongs under "Can't prove" — the README
lists unresolved imports as a category that is never silently dropped.

## Actual

`br map --json`:

```json
{
  "edges": [
    "models.py imports base.py resolved",
    "app.py imports models.py resolved"
  ],
  "unverified": [],
  "warnings": []
}
```

No `extends` edge exists. `br changed --json` after editing `base.py`:

```json
{
  "changed": ["base.py#Base.hello"],
  "affected": [],
  "unverified": [],
  "stats": { "files": 3, "symbols": 4, "links": 2, "ms": 578, "testsTotal": 0, "testsTotalSource": "glob" },
  "warnings": []
}
```

```
1 file changed since HEAD
  base.py

Blast radius: 0 symbols across 0 files   [python]

Tests to run: 0 of 0

Can't prove (0)
```

## Why it matters

Wildcard imports are idiomatic in Django models/apps. A base-class edit in such a module looks
like it affects nothing, and the risk ranking, the test selection and the "Can't prove" list are
all empty at the same time.
