# robust-py-unknown-receiver — an untyped receiver call is dropped without a note

**Reproduces:** `child.hello()` where `child` has no annotation produces no edge and no
"Can't prove" entry, although the README lists "method calls on a receiver whose type can't be
proven" as a Python category that is always listed. Changing `Base.hello` then reports an empty
blast radius while `app.py` clearly calls it.

## Layout

```
base.py     class Base: def hello(self) -> 1
models.py   from base import Base   /   class Child(Base): pass
app.py      from models import Child   /   def use(child): return child.hello()
```

## How to reproduce

```sh
cp -r test/fixtures/robust-py-unknown-receiver /tmp/py-receiver && cd /tmp/py-receiver
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br map --json
sed -i 's/return 1/return 2/' base.py
br changed --json
```

## Expected

`app.py:5` is a call on a receiver whose type cannot be proven. Either the adapter resolves it
(here `use` is called with a `Child`, so `Base.hello` is reachable) or it lists the site under
`unverified` with a reason, as documented. It should not vanish.

## Actual

`br map --json`:

```json
{
  "edges": [
    "models.py imports base.py resolved",
    "models.py#Child extends base.py#Base resolved",
    "app.py imports models.py resolved"
  ],
  "unverified": [],
  "warnings": []
}
```

There is no edge for `app.py#use` and no `unverified` entry. `br changed --json` after editing
`base.py`:

```json
{
  "changed": ["base.py#Base.hello"],
  "affected": [],
  "unverified": [],
  "stats": { "files": 3, "symbols": 4, "links": 2, "ms": 641, "testsTotal": 0, "testsTotalSource": "glob" },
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

Untyped receivers are the normal style in test suites and service code. Every such call
disappears from both the blast radius and the "Can't prove" list, so the two empty sections
together claim certainty the analysis does not have.
