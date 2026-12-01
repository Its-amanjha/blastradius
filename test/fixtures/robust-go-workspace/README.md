# robust-go-workspace — a `go.work` repository is not analysed at all

**Reproduces:** when the repository root is a Go workspace (`go.work`) instead of a module,
`br map` returns files and packages but **0 edges**, and every change reports an empty blast
radius. Observed on a 1,518-file Go workspace repository (etcd, `go.work` at the root).

## Layout

```
go.work           use (./moda ./modb)
moda/go.mod       module example.com/moda   + a.go (package a, func A)
modb/go.mod       module example.com/modb   + b.go (package b, imports example.com/moda)
```

## How to reproduce

```sh
cp -r test/fixtures/robust-go-workspace /tmp/go-workspace && cd /tmp/go-workspace
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

go list ./...     # what the adapter runs; fails at a workspace root
br map --json
sed -i 's/return 1/return 2/' moda/a.go
br changed --json
```

## Expected

`go list ./...` cannot answer at the workspace root (see below), so the adapter should walk the
modules listed in `go.work` — or, at minimum, fall back to the parse-only graph that it already
uses elsewhere and report `pkg:modb imports pkg:moda` as `inferred`. Instead the fallback sees no
root `go.mod`, derives an empty module path, matches no import, and produces nothing.

## Actual

```
$ GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly go list ./...
pattern ./...: directory prefix . does not contain modules listed in go.work or their selected dependencies
```

`br map --json`:

```json
{
  "nodes": ["moda/a.go", "modb/b.go", "pkg:moda", "pkg:modb"],
  "edges": [],
  "unverified": [],
  "warnings": [
    "go unavailable; parse-only fallback (inferred imports, name-match calls)",
    "module cache cold; external packages not analysed"
  ]
}
```

`br changed --json` after editing `moda/a.go`:

```json
{
  "changed": ["moda/a.go"],
  "affected": [],
  "stats": { "files": 5, "symbols": 0, "links": 0, "ms": 350, "testsTotal": 0, "testsTotalSource": "glob" },
  "warnings": [
    "go unavailable; parse-only fallback (inferred imports, name-match calls)",
    "module cache cold; external packages not analysed"
  ]
}
```

```
1 file changed since HEAD
  moda/a.go

Blast radius: 0 symbols across 0 files   [go]

Tests to run: 0 of 0

Can't prove (0)
```

## Why it matters

`go.work` is the standard layout for multi-module Go repositories. On them the tool degrades to
"no links anywhere" while still exiting 0 and printing an environment warning that says Go is
unavailable, although `go version` and `br doctor` both succeed.
