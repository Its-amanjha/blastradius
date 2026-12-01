# robust-go-nomodule — a Go tree with no `go.mod` yields zero links

**Reproduces:** a Go project without a `go.mod` at the repository root is analysed in the
documented parse-only fallback, but the fallback produces **no import edges and no call edges**,
and the warning blames a missing toolchain even when `go` is installed. Observed on a 4,128-file
Go repository that vendors its dependencies and has no root `go.mod` (Docker CLI): `br map`
returned 3,500 nodes and **0 edges**, `br changed` reported `"symbols": 0, "links": 0`.

## Layout

```
go/a/a.go   package a; func A() int { return 1 }
go/b/b.go   package b; import "example.com/thing/go/a"; func B() int { return a.A() + 1 }
```
No `go.mod`, no `go.work`. `go version` works and `br doctor` reports `ok go`.

## How to reproduce

```sh
cp -r test/fixtures/robust-go-nomodule /tmp/go-nomodule && cd /tmp/go-nomodule
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br map --json
sed -i 's/return 1/return 2/' go/a/a.go
br changed --json
```

## Expected

Without module metadata, the fallback described in the README ("import links become `inferred`,
calls become `name-match` guesses") should at least link `pkg:go/b` to `pkg:go/a` by the
`example.com/thing/go/a` import, or say plainly that the import path could not be matched. A
`go.mod` placed at the root makes the same tree produce exactly those edges (verified: `pkg:go/b
imports pkg:go/a inferred`, `go/b/b.go calls go/a/a.go#A name-match`), so the fallback itself
works — it is the missing root `go.mod` that silently disables it.

## Actual

`br map --json`:

```json
{
  "nodes": ["go/a/a.go", "go/b/b.go", "pkg:go/a", "pkg:go/b"],
  "edges": [],
  "unverified": [],
  "warnings": [
    "go unavailable; parse-only fallback (inferred imports, name-match calls)",
    "module cache cold; external packages not analysed"
  ]
}
```

`br changed --json` after editing `go/a/a.go`:

```json
{
  "changed": ["go/a/a.go"],
  "affected": [],
  "stats": { "files": 2, "symbols": 0, "links": 0, "ms": 352, "testsTotal": 0, "testsTotalSource": "glob" },
  "warnings": [
    "go unavailable; parse-only fallback (inferred imports, name-match calls)",
    "go/a/a.go: no go.mod above it, so no go test runner",
    "module cache cold; external packages not analysed"
  ]
}
```

```
1 file changed since HEAD
  go/a/a.go

Blast radius: 0 symbols across 0 files   [go]

Tests to run: 0 of 0

Can't prove (0)
```

`go` is installed and `br doctor` reports it as `ok`; the warning text says otherwise.

## Why it matters

Every Go change in such a repository reports "nothing affected" while the run still exits 0, and
the only hint is a warning that names the wrong cause.
