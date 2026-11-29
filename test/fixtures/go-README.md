# Go fixtures — acceptance map (WP-05)

Two hand-written fixtures with hand-written answer keys. They are the **expected output** of the
Go adapter, not input to it. Nothing here is generated: every id and line number was read off the
files below.

| Fixture | Module | What it proves |
|---|---|---|
| `go-basic/` | `example.com/basic` (`go 1.21`) | M4 (package graph, both dynamic blind spots, syntax-error survival) and the no-entry-points risk case |
| `go-checkout/` | `example.com/checkout` (`go 1.22`) | M5/M6/M7 (the `cart.Total ← checkoutHandler ← mux.HandleFunc` chain, high risk, `go test` selection) |

Every expected value is in the fixture's `expected.json` (format: `docs/agents/CONTRACTS.md` C2).

---

## 1. PRD acceptance → file:line

| PRD item | Fixture | Evidence (file:line) |
|---|---|---|
| M1 — survives a syntax-error file | go-basic | `internal/broken/broken.go:5` — `func Missing( {` does not parse; `internal/cart` and `internal/api` are unaffected |
| M1 — one directory whose name contains a space | go-basic | `internal/odd dir/loader.go:1` — file discovered, excluded from the build by `//go:build ignore` (see §3.1) |
| M4 — two packages | go-basic | `internal/cart/cart.go:2`, `internal/api/api.go:2` |
| M4 — `_test.go` in both packages | go-basic | `internal/cart/cart_test.go:1` (in-package), `internal/api/api_test.go:1` |
| M4 — package graph correct | go-basic | `internal/api/api.go:7` imports `example.com/basic/internal/cart` → edge `pkg:internal/api → pkg:internal/cart` |
| M4 — one interface method call is `unverified` | go-basic | `internal/api/api.go:18-19` — `var priced cart.Pricer = p`; `priced.Price()` → reason `interface-call` |
| M4 — one `reflect` call is `unverified` | go-basic | `internal/api/api.go:25` — `reflect.ValueOf(f).Call(nil)` → reason `reflect` |
| M4 — run still works with `go` absent (degraded banner) | go-basic | run `br changed` in this fixture with `C:\Program Files\Go\bin` removed from `PATH`; expected: parse-only, no crash (banner is the CLI's job) |
| M5 — changed symbol, body edit | go-checkout | `internal/cart/cart.go:21` (`func Total`), scenario `change Total body` |
| M6 — `cart.Total ← api.checkoutHandler ← router` | go-checkout | `internal/cart/cart.go:21` → `internal/api/handler.go:12` → `internal/api/router.go:8` |
| M6 — the handler is a high-risk entry point (0 hops) | go-checkout | `expected.json` scenario, affected `internal/api/handler.go#checkoutHandler`, `risk: high`, `via: ["POST /checkout"]` at `internal/api/router.go:8` |
| M6 — `cmd/server` is high as a package entry point | go-checkout | `cmd/server/main.go:10` (`func main`), affected `pkg:cmd/server` at distance 2, `risk: high` |
| M6 — package-level **and** symbol-level entries | go-checkout | `expected.json` scenario lists `pkg:internal/api`, `pkg:cmd/server` and `…#checkoutHandler`, `…#Cart.Sum` |
| M6 — no entry point at all ⇒ proven dependent is `med` | go-basic | `expected.json` scenario: `internal/api/api.go#Checkout` at distance 1, `risk: med` (module has no `package main`, no route) |
| M6 — Go 1.22 method+path registration is recognised | go-checkout | `internal/api/router.go:8` — `mux.HandleFunc("POST /checkout", checkoutHandler)`, stdlib `net/http` only |
| M6 — a method that calls the changed function | go-checkout | `internal/cart/cart.go:30-32` — `func (c *Cart) Sum() int { return Total(c.Items) }` |
| M7 — `go test` package selection | go-checkout | `expected.json` scenario `tests`: `go test ./internal/cart`, `go test ./internal/api`; both really pass |
| M7 — `go test` runs and passes | go-checkout | `go test ./...` → `ok example.com/checkout/internal/api`, `ok example.com/checkout/internal/cart` |
| M7 — `go test -list` (collection) works offline | go-basic / go-checkout | `go test -list '.*' ./internal/cart ./internal/api` lists the six test functions under `GOPROXY=off` |

## 2. C2 acceptance

| C2 requirement | Evidence |
|---|---|
| `expected.json` parses | both files parse (commands in §4) |
| every id in `edges` appears in `nodes` | checked mechanically, both fixtures: OK |
| every node file exists | checked mechanically, both fixtures: OK |
| every line points at the declaration | checked mechanically (`^func`, `^type`, `endLine` is `}`) and read by hand: OK |
| one file with a syntax error | `go-basic/internal/broken/broken.go:5` |
| one directory whose name contains a space | `go-basic/internal/odd dir/` (see §3.1 for why it cannot hold a used package) |
| no installs | `go.mod` files have zero `require` lines; no `go.sum` |

## 3. Conventions this answer key assumes (read before comparing output)

### 3.1 A Go package cannot live in a directory whose name contains a space

`test/fixtures/go-basic/internal/odd dir/` exists to exercise space-in-path handling, but no
**used** package can be placed there: Go rejects any import path containing a space, and it
rejects the directory even when nothing imports it. Verified on Go 1.27.4
(`GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly`):

```
malformed import path "example.com/spc/odd dir": invalid char ' '
```

So the directory holds `loader.go` behind `//go:build ignore`: `git`-based discovery sees the
file, `go list ./...` and `go vet ./...` do not see a package there. That is deliberate — it
is the build-tag blind spot (PRD §7.4) plus the space-path case in one file, and it keeps
`go vet ./...` clean. `expected.json` therefore has a **file** node
`internal/odd dir/loader.go` and **no** package or symbol node for it.

### 3.2 Node kinds

`NodeKind` in `src/core/model.ts` has no `type` or `interface` member. Go `type` declarations
(including the `Pricer` interface) are recorded as `kind: "struct"`. If the orchestrator prefers a
new `interface`/`type` kind, this is a mechanical change in both `expected.json` files.

### 3.3 Ids

Per C1: package `pkg:<module-relative dir>`, symbol `<file>#<Name>`, method
`<file>#<Type>.<Method>` with no `*`. So `internal/cart/cart.go#Cart.Sum`, never
`…cart.go#(*Cart).Sum`. The interface method `Pricer.Price` declared inside `type Pricer
interface` is **not** a node (it has no body); the concrete `FixedPrice.Price` is.

### 3.4 Edge confidences

- `calls`: `resolved` — `go/types` identified the target `*types.Func`.
- `imports` (package → package): `inferred` — the import is explicit and unambiguous, which is
  the PRD §5.3 definition of `inferred`. If the orchestrator wants toolchain facts labelled
  `resolved` instead, change these edges only.
- `tests` (test file → source file): `resolved` where the package under test is obvious from the
  package clause and a proven call.
- A composite-literal type reference (`cart.Item{…}`) and a plain value passed as a function
  argument are **not** `calls` edges. The one function-value case is a registration and is
  modelled explicitly (3.5).

### 3.5 Registration modelling (`go-checkout`)

`mux.HandleFunc("POST /checkout", checkoutHandler)` at `internal/api/router.go:8` yields three
things, all listed in `expected.json`:

1. a synthetic `route:POST /checkout` node, `file internal/api/router.go`, line 8;
2. `route:POST /checkout → internal/api/handler.go#checkoutHandler` (`calls`, `resolved`) — the
   entry-point fact that makes the handler high risk;
3. `internal/api/router.go#RegisterRoutes → internal/api/handler.go#checkoutHandler` (`calls`,
   `resolved`) — the handler value is taken in `RegisterRoutes`.

`expected.json` `entries` also carries `file`/`line` next to C2's `id`/`kind`/`label`, because
`EntryInfo` in `model.ts` has those fields (`viaAt` needs them).

### 3.6 Risk arithmetic in the `go-checkout` scenario

Change: `Total` body (`internal/cart/cart.go:21`), `changeType: body`.

| Node | Distance | Entry point and hops | Risk |
|---|---|---|---|
| `internal/api/handler.go#checkoutHandler` | 1 | itself (registered handler) — 0 hops | high |
| `internal/cart/cart.go#Cart.Sum` | 1 | `cart.Sum → cart.Total → checkoutHandler` — 2 hops | high |
| `pkg:internal/api` | 1 | contains the registered handler — 0 hops | high |
| `pkg:cmd/server` | 2 | itself (`func main` at `cmd/server/main.go:10`) — 0 hops | high |

`Cart.Sum` is `high` because PRD §5.3 caps at **≤ 2** proven hops and its nearest entry point is
exactly 2 hops away. In `go-basic` there is no entry point at all (no `package main`, no route,
no root package), so `internal/api/api.go#Checkout` is `med` — that is the contrast the two
scenarios are there to pin down.

### 3.7 Deliberate difference from the brief's snippet

The brief writes the interface case as `var p Pricer; p.Price()`. Go rejects a declared-and-never
used variable, so `internal/api/api.go:18-19` uses a parameter of interface type and a second
interface variable (`var priced cart.Pricer = p`); the static situation is identical: the call
dispatches on an interface value and cannot be proven. There is exactly **one** interface call
site in `go-basic`, so exactly one `interface` item in `unverified`.

## 4. How to run

Go is not on `PATH` on the owner's machine; always set all three variables.

```bash
export PATH="/c/Program Files/Go/bin:$PATH"
export GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly

cd test/fixtures/go-basic
go vet ./...                 # reports internal/broken only, exit 1
go test ./internal/cart ./internal/api   # ok, ok

cd test/fixtures/go-checkout
go vet ./...                 # no output, exit 0
go test ./...                # ok, ok, [no test files]
node -e 'JSON.parse(require("fs").readFileSync("expected.json","utf8"))'
```

I could not write a test that asserts these expectations — no analyser exists yet (WP-05 is the
answer key). The later harness should read `expected.json` and compare.
