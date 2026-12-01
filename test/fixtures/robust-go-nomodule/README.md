# robust-go-nomodule — a Go tree with no `go.mod` is linked by directory name and says so

**Regression fixture for:** a Go tree with no module metadata used to produce **zero links** with
a warning that blamed a missing toolchain, although `go` was installed. Now the tree is grouped
into packages by directory, imports are matched by their longest directory suffix, calls by their
import alias, and one warning line says exactly what was inferred.

Observed originally on a 4,128-file Go repository without a root `go.mod` (Docker CLI): 0 edges,
`"symbols": 0, "links": 0`, warning `go unavailable; parse-only fallback`.

## Layout

```
go/a/a.go   package a; func A() int { return 1 }
go/b/b.go   package b; import "example.com/thing/go/a"; func B() int { return a.A() + 1 }
expected.json
```

## How to reproduce

```sh
cp -r test/fixtures/robust-go-nomodule /tmp/go-nomodule && cd /tmp/go-nomodule
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br doctor          # "go modules none found; Go files are matched by directory name (inferred)"
br map --json
sed -i 's/return 1/return 2/' go/a/a.go
br changed
```

## Expected (and actual)

`br map --json` — the import path is resolved by the directory suffix `go/a`:

```
nodes 5 edges 2
  go/b/b.go calls go/a/a.go#A name-match
  pkg:go/b imports pkg:go/a inferred
warnings ["no go.mod found under .; Go changes are reported without symbols",
          "no go.mod found under .; Go imports are matched by directory name (inferred)"]
```

`br changed` after editing `go/a/a.go` reports no symbols — there is no typed package to name
them — and the JSON carries the reason:

```
1 file changed since HEAD
  go/a/a.go

Blast radius: 0 symbols across 0 files   [go]

Tests to run: 0 of 0

Can't prove (0)

4 files · 2 links · 0.4s
```

The text renderer does not print the warning list; `br changed --json` carries
`"no go.mod found for changed Go files under …; their changes are not analysed"`.

`test/unit/adapter-go/workspace.test.mjs` asserts the two edges, the warning, and that no
"go unavailable" line appears while a Go toolchain is installed.
