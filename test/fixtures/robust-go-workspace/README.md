# robust-go-workspace — a `go.work` repository is analysed as one workspace

**Regression fixture for:** a repository whose root is a Go workspace (`go.work`) used to be
analysed as "no module": every change reported 0 symbols and 0 links while the warning blamed a
missing toolchain. The workspace `use` list is the module set now.

Observed originally on a 1,518-file Go workspace repository (etcd): `br map` covered only the
root module (`imports: 2`), and most cross-module edges were missing.

## Layout

```
go.work           use (./moda ./modb)
moda/go.mod       module example.com/moda   + a.go (package a, func A)
modb/go.mod       module example.com/modb   + b.go (package b, imports example.com/moda)
expected.json     the exact graph this fixture must produce
```

## How to reproduce

```sh
cp -r test/fixtures/robust-go-workspace /tmp/go-workspace && cd /tmp/go-workspace
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br doctor                          # 2 modules from go.work, with their paths
br map --json
sed -i 's/return 1/return 2/' moda/a.go
br changed
```

## Expected (and actual)

`br doctor` lists the modules the analysis will use:

```
  go modules  2 modules from go.work
              moda (example.com/moda)
              modb (example.com/modb)
```

`br map --json` links the two modules with no warning:

```
nodes 6 edges 2
  modb/b.go#B calls moda/a.go#A resolved
  pkg:modb imports pkg:moda resolved
warnings []
```

`br changed` after editing `moda/a.go`:

```
1 file changed since HEAD
  moda/a.go

Blast radius: 2 symbols across 2 files   [go]

  MED  modb  modb:1       package of the affected symbol B
  MED  B()   modb/b.go:5  calls A

Tests to run: 0 of 0

Can't prove (0)
```

`test/unit/adapter-go/workspace.test.mjs` asserts these nodes and edges from `expected.json`,
that the changed symbol reaches `modb/b.go#B`, and that a third module with an undownloadable
dependency still links the workspace offline (empty `GOMODCACHE`, `GOPROXY=off`).
