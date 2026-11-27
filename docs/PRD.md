# PRD — blastradius

**Document status:** draft v1 · **Last updated:** 2026-11-30
**Owner:** (you) · **Target platform:** Windows, macOS, Linux · **Language of the tool:** TypeScript (Node)
**Name (decided 2026-11-29):** `blastradius` — npm name verified free on 2026-11-29, CLI binary
`blastradius` with the short alias `br`. Chosen because "blast radius" is already the term of art
for how far damage from a change spreads, so the name explains the tool without a README.
**Project directory:** `E:\blastradius` (decided 2026-11-30; replaces `C:\Users\admin\projects\blastradius`)

---

## Decision log

| Date | Decision | Sections changed |
|---|---|---|
| 2026-11-30 | Project lives in `E:\blastradius` | header, §0 |
| 2026-11-30 | Analysis is two-tier: a cheap, cached module graph for the whole repo, then symbol-level resolution only on files that can reach a changed file | §5.1, §7.1 |
| 2026-11-30 | Runner-native selectors (`jest --findRelatedTests`, `vitest related`) run only inside `br test` or with `--runner-assist`, because they load project config (= executing project code) and cost 1–3 s each | §2.3, §6, §7.1, §11 |
| 2026-11-30 | Accuracy is measured with ≥30 automatically generated mutants per language, not one hand-made breaking change | §9 (M9), §10, §12 |
| 2026-11-30 | Risk model rewrite **including the hop-distance cap**: HIGH only when the nearest entry point is ≤ 2 proven hops away (0 = the node is itself an entry point); MED for any other node reached only through proven edges; LOW when any hop on the path is `name-match` or `unknown`. "Exported" alone never makes an entry point; fan-in and change type only order items within a tier | §5.3, §7.1 |
| 2026-11-30 | Statically matchable pytest fixtures are `inferred`: test argument name → fixture defined in the same file or a same/parent-directory `conftest.py`, including the fixture's own transitive calls and fixture-to-fixture arguments. Fixture overrides, parametrised fixtures and `request.getfixturevalue()` stay in `Can't prove` | §2.3, §2.4, §4.1, §5.2, §7.3, §9 (M3) |
| 2026-11-30 | Go: `go list` runs without `-deps`; `GOTOOLCHAIN=local`, `GOPROXY=off` and `GOFLAGS=-mod=readonly` are always set together, because the no-network guarantee depends on all three. Reverse edges are computed by the core from `Imports` | §5.2, §7.4, §11 |
| 2026-11-30 | Python helper runs as `<python> -I -S`. Windows resolution order: `py -3`, then `python`. If either resolves to the WindowsApps Store stub, report "python unavailable" and never execute it | §7.3, §11 |
| 2026-11-30 | M7: unit runners (vitest, jest, node:test, pytest, unittest, go test) must really run and pass. Playwright and Cypress only require a valid emitted command, checked with `br test --dry-run`, plus a printed note that a running app is required. The mockup is copied to `docs/blastradius-output-mockup.html` | §4.2, §9 (M7, M8) |
| 2026-11-30 | Test validation (supersedes the `--dry-run` check above). **Runner gate rule**, stated once in §4.3: any runner mode that loads config, imports modules or builds the project runs only in `br test` / `--runner-assist`; `list` and `collected` are instances of it. Playwright validated with `playwright test --list <files>`, cached per file hash. pytest `--collect-only` and `go test -list` give `collected`; `go test -list` compiles and runs `init()`, so a build failure (e.g. cold cache under `GOPROXY=off`) yields `"validated": "none"` plus `validatedReason`, never a missing entry and never a network retry. Cypress: path check only (`--spec` paths + `cypress.config.*`), no verify or run, labelled `unvalidated`. Every JSON `tests` entry carries `"validated": "list" \| "collected" \| "paths" \| "none"`; `testsTotalSource` is `"list" \| "collected" \| "glob"`. M7 is not met for any runner unless its label is honest | §4.3, §9 (M7), §11 |

---

## 0. Environment this must run on

| Tool | Version on the owner's machine | Needed for |
|---|---|---|
| Node | 26.13.1 | the CLI itself |
| Python | 3.13.14 | the Python adapter |
| Go | 1.27.4 (installed 2026-11-29, at `C:\Program Files\Go`) | the Go adapter |
| git | 2.56.0 | diffing |
| Docker | 29.9.3 (optional) | the accuracy sandbox, later |

OS is Windows 11. Shell is Git Bash on Windows. All paths must handle spaces and backslashes.
Project root: `E:\blastradius`.

---

## 1. Summary

`blastradius` is a command-line tool that answers one question: **"what did my change affect?"**

Given a project and its uncommitted edits, it reports:

1. what depends on the changed code, ranked by risk, with the chain of hops that connects them;
2. exactly which tests to run instead of the whole suite;
3. what it could not prove, listed explicitly rather than guessed.

Supported in v1: **TypeScript, JavaScript, Python, Go**. No server, no database, no API key, no
network access, no AI at runtime. Target runtime: about two seconds.

Positioning line: **"It tells you what you broke."**

## 2. Problem and differentiation

### 2.1 Problem

A developer changes one function inside a codebase bigger than their memory. Nothing visible
breaks; something three hops away does — an API route, a component, a background job. They find
out from a bug report. The alternative is to remember the whole dependency web, or to run the full
test suite on every edit, which is slow enough that people stop doing it.

### 2.2 Prior art — state this honestly in the README

"Run only affected tests" is not a new idea. Existing tools cover slices of it:

| Tool | Coverage |
|---|---|
| `jest --onlyChanged`, `--findRelatedTests` | JS: test files from git + static import graph |
| `vitest --changed`, `vitest related` | Same, static imports only |
| `pytest-testmon` | Python: test-level selection via Coverage.py, remembers prior passes |
| `nx affected`, `turbo --affected` | Monorepo: project/task-level selection |
| Bazel `rdeps`, Gradle, Develocity PTS | Build-graph and learned selection |
| `go test` cache | Go: package-level reuse |

### 2.3 What we add — the four differentiators

1. **One tool across languages.** A polyglot repo (Go service + TS frontend + Python tooling) is
   analysed in one pass and answered in one result.
2. **The why, with risk ranking.** Not "run `cart.test.ts`", but "**HIGH**: `placeOrder()` at
   `orders.ts:41` calls your change and is reachable from `POST /api/checkout`". Competitors return
   a file list; none explains the chain.
3. **A first-class "Can't prove" bucket.** Interface dispatch, `getattr`, `obj[key]`, dynamic
   fixture lookups (`request.getfixturevalue`), reflection, string-keyed registries. Competitors drop these silently — that silence is
   the main cause of poor recall.
4. **Zero configuration inside any repo.** No runner plugin, no build-system setup. Usable from a
   pre-commit hook, CI, or an AI coding agent.

**Reuse rule:** where the ecosystem already selects files (`jest --findRelatedTests`,
`vitest related`, `go list`), call it and merge its answer with ours. Do not rebuild it.
Our value is the graph, the ranking, the explanation and the honesty bucket.

Exception (decided 2026-11-30): JS runner selectors load the project's config files
(`jest.config.js`, `vite.config.ts`), which executes project code, and each costs 1–3 s. They
therefore run only inside `br test` or when the user passes `--runner-assist`, never in a plain
`br changed`. `go list` does not execute project code and may run always.

### 2.4 Inherited lesson

RepoAtlas (github.com/rajatsxngh/RepoAtlas) published recall 0.167 for static impact analysis
against real sandboxed test failures, because Python tests reach code through `conftest.py`
fixtures that its static graph did not model. Most fixture wiring is static: pytest matches a test
argument name to a fixture in the same file or a same/parent-directory `conftest.py`. This project
resolves those cases as `inferred` edges (§7.3). Only the truly dynamic cases (fixture overrides,
parametrised fixtures, `request.getfixturevalue()`) go in `Can't prove`. The planned fix for what
remains is coverage fusion (v1.1), not more guessing.

## 3. Users and the daily loop

A developer editing a codebase bigger than their memory:

1. Changes some functions.
2. Runs `blastradius` (or `br`).
3. Sees what depends on it, what is dangerous, and the tests to run.
4. Runs only those tests and commits.

Secondary: someone onboarding into unfamiliar code (needs the map), a PR reviewer (needs the
reach, not the diff), and an AI coding agent that must check its own edits.

## 4. Output contract

Three outputs from one analysis, in order of importance. Identical shape in every language.

### 4.1 Terminal text — the primary product

```
$ br changed

3 files changed since HEAD~1
  src/lib/cart.ts
  src/lib/pricing.ts
  src/components/CheckoutButton.tsx

Blast radius: 11 symbols across 7 files   [typescript]

  HIGH  placeOrder()      src/api/orders.ts:41          calls calculateTotal
        reached by POST /api/checkout  route.ts:9
  HIGH  useCart()         src/hooks/useCart.ts:22       calls calculateTotal
  MED   OrderSummary()    components/OrderSummary.tsx:30  renders useCart
  MED   invoicePdf()      src/lib/invoice.ts:88         calls calculateTotal
  LOW   formatCurrency()  src/lib/format.ts:12          name match only (guess)

Tests to run: 3 of 214
  src/lib/cart.test.ts        imports cart.ts           proven
  src/hooks/useCart.test.tsx  imports useCart.ts        proven
  e2e/checkout.spec.ts        hits POST /api/checkout  unproven

Can't prove (2)
  src/workers/report.worker.ts:63   call via string key
  src/legacy/discounts.js           plain JS, no types

812 files · 19,833 links · 2.1s
```

Python:

```
$ br changed

2 files changed since HEAD~1
  shop/cart.py
  shop/pricing.py

Blast radius: 9 symbols across 5 files   [python]

  HIGH  place_order()     shop/api/orders.py:41         calls calculate_total
        reached by POST /api/checkout  urls.py:9  (@router.post)
  HIGH  checkout_view()   shop/views.py:12             calls calculate_total
        reached by HTTP view  urls.py:14
  MED   monthly_report()  shop/reports.py:88           calls calculate_total
  MED   Cart.total()      shop/cart.py:54              method on changed class
  LOW   format_money()    shop/utils.py:12             name match only (guess)

Tests to run: 3 of 96
  tests/test_cart.py                 imports shop.cart                 proven
  tests/test_checkout.py             imports shop.api.orders           proven
  tests/test_reports.py              fixture cart_service (conftest)   inferred

Can't prove (3)
  tests/test_admin.py:22           request.getfixturevalue(name)
  shop/tasks.py:63                 celery task resolved by string name
  shop/plugins/legacy.py           getattr() dispatch

1,214 files · 8,402 links · 1.7s
```

Go — reports both package level (what `go test` needs) and symbol level (what a human needs):

```
$ br changed

2 files changed since HEAD~1
  internal/cart/cart.go
  internal/pricing/pricing.go

Blast radius: 6 packages across 3 modules   [go]

  HIGH  internal/api     handler.go:41    calls cart.Total
        entry point: HTTP handler registered in router.go:22
  HIGH  cmd/server       main.go:14       imports internal/api
  MED   internal/report  report.go:88     calls cart.Total
  LOW   internal/legacy  name match only (guess)

Tests to run: 3 packages of 41
  ./internal/cart      Total() tests live in this package
  ./internal/api       imports internal/cart    proven
  ./internal/report    imports internal/cart    proven

Can't prove (2)
  internal/dispatch/handlers.go:63   map[string]func dispatch (interface call)
  internal/report/plugin.go          reflect.ValueOf(...).Call
```

Rules:
- Every affected item shows a `why` phrase and a `file:line`.
- Nothing is stated as fact unless the edge was proven. Guesses are labelled.
- Unanalysable things go in `Can't prove`. Never silently dropped.
- Dominant language shown as `[typescript]`, `[python]`, `[go]` or `[mixed]`.
- Respect `NO_COLOR`; no ANSI when piped.

### 4.2 HTML chart — `br report`

One self-contained `.html` file: no server, no external assets, opens offline.

- Header: repo, commit sha, dirty flag, files/links scanned, duration, languages.
- Headline: "You changed `calculateTotal()` in `src/lib/cart.ts` — 11 depend on it, 3 tests cover
  it, 2 unproven".
- Left: dependency chart. Changed symbol(s) in the centre; affected symbols on rings by hop
  distance. Solid line = proven edge, dashed = guess. Colour = risk.
- Right: tests to run with copy-ready commands; affected list by risk; `Can't prove` panel.
- Legend for solid/dashed and risk colours.

Reference mockup (match its shape): `docs/blastradius-output-mockup.html` (copied into the repo
2026-11-30 so M8's acceptance is reproducible).

### 4.3 JSON — `--json`, `--out <file>`

```json
{
  "tool": "blastradius",
  "version": "0.1.0",
  "source": { "root": "C:/proj", "sha": "a1b2c3d", "dirty": true,
              "languages": ["typescript", "python", "go"] },
  "changed": [
    { "file": "src/lib/cart.ts", "line": 18, "symbol": "calculateTotal",
      "kind": "function", "language": "typescript", "exported": true,
      "hunks": [[18, 42]] }
  ],
  "affected": [
    { "symbol": "placeOrder", "file": "src/api/orders.ts", "line": 41,
      "kind": "function", "language": "typescript", "distance": 1, "risk": "high",
      "confidence": "resolved", "why": "calls calculateTotal",
      "via": ["POST /api/checkout"] }
  ],
  "tests": [
    { "file": "src/lib/cart.test.ts", "reason": "imports cart.ts",
      "confidence": "resolved", "language": "typescript",
      "command": "vitest run src/lib/cart.test.ts", "validated": "none" },
    { "file": "e2e/checkout.spec.ts", "reason": "hits POST /api/checkout",
      "confidence": "unknown", "language": "typescript",
      "command": "playwright test e2e/checkout.spec.ts", "validated": "list" }
  ],
  "unverified": [
    { "file": "src/workers/report.worker.ts", "line": 63,
      "reason": "dynamic call via string key" }
  ],
  "stats": { "files": 812, "symbols": 5210, "links": 19833, "ms": 2140,
             "testsTotal": 214, "testsTotalSource": "list" }
}
```

Stable, deterministically sorted, no source contents, no absolute paths outside `source.root`.

**Runner gate rule (the single statement; decided 2026-11-30).** Any runner mode that loads the
project's config, imports its modules, or builds it executes project code, and therefore runs only
inside `br test` or when the user passes `--runner-assist` — never from `br changed`, `br uses`,
`br report` or `br map`. This applies to every current and future runner. `list`, `collected` and
runner-native selectors are instances of this rule, not special cases.

`validated` (required on every `tests` entry; decided 2026-11-30) records how the emitted command
was checked, so a reader can tell a proven command from a plausible one:

| value | meaning |
|---|---|
| `list` | The runner's own list mode confirmed the files (`playwright test --list <files>`). Gated |
| `collected` | The runner's collection step confirmed the tests: `pytest --collect-only` (imports test modules) or `go test -list` (compiles the package and runs `init()`). Gated |
| `paths` | Only file existence was checked (Cypress: every `--spec` path exists and `cypress.config.*` is present). Shown as `unvalidated` in terminal output |
| `none` | Not checked, or the check failed. If a check was attempted and failed (e.g. `go test -list` build failure with a cold module cache under `GOPROXY=off`), the entry stays in the list and `validatedReason` is **required**. If no check was attempted (e.g. the gate was closed), `validatedReason` is **omitted**. A failed check is never retried in a way that touches the network |

`testsTotalSource` says where the "Y" in "X of Y" came from: `list` (runner list output, e.g.
Playwright), `collected` (runner collection output, e.g. pytest node IDs) or `glob` (our
file-pattern count, used when the gate was closed or the check failed). Same mechanism for every
runner; no runner gets a separate one.

## 5. Architecture: one core, N adapters

### 5.1 Adapter interface

```
discover(root)                     -> { files: FileRef[], languages: string[] }
moduleGraph(files, ctx)            -> { nodes: Node[], edges: Edge[] }   // file/module/package level, cheap, cached per file
changedSymbols(diff)               -> ChangedSymbol[]                    // line ranges -> innermost declaration
resolveUses(targets, candidates)   -> { nodes: Node[], edges: Edge[] }   // symbol level, only on candidate files
testSelector()                     -> { command(testFiles), fileGlobs, conventions }
capabilities()                     -> { fidelity: "high"|"medium"|"low", toolchain: string|null,
                                        available: boolean, degradedReason: string|null }
```

**Two-tier analysis (decided 2026-11-30).** The core never asks an adapter for a full call graph
of the repo on a normal run:

1. `moduleGraph` builds the import graph for every file. It is cheap and cached per file content
   hash.
2. The core takes the changed symbols, walks the module graph in reverse to find candidate files
   (those that can reach a changed file within the depth budget), and calls `resolveUses` with
   only those files.
3. `resolveUses` is called again for each new hop of the reverse BFS (callers of callers).

`br map` is the only command that asks for symbol-level analysis of every file, and it is allowed
to be slow.

Traversal, risk ranking, test merging, text rendering, HTML report, JSON and the CLI contain **zero**
language-specific code. Adding a language = adding one directory and registering it.

### 5.2 Language matrix

| Language | Analyzer | Fidelity | Toolchain | Blind spots → `Can't prove` |
|---|---|---|---|---|
| TypeScript/JS | `typescript` compiler API: `createProgram`, `getSymbolAtLocation`, `getAliasedSymbol` | high | node (bundled) | `import(expr)`, `obj[key]()`, registries, HOCs, DI |
| Python | stdlib `ast` via a tiny read-only helper run as `python -I -S`; never imports the project | medium | python 3.x | `getattr`, `globals()[x]`, plugin maps, fixture overrides, parametrised fixtures, `request.getfixturevalue()`, Celery string names, `importlib` |
| Go | `go list -e -json ./...` (no `-deps`) + `go/types` helper; parse-only fallback without `go` | high | go 1.21+ (optional) | interface dispatch, reflection, plugins, build-tag files |
| Rust (v1.1) | `cargo metadata --offline` + `cargo check --message-format=json` | medium | cargo | macros, trait objects |
| Java/Kotlin (v1.1) | `jdeps` + Maven/Gradle dep tree | medium-coarse | jdk | reflection, Spring wiring |
| Ruby, PHP, C#, C/C++ (v2) | parse-only + ecosystem tools where cheap | low-medium | — | most dynamic features |

**Degraded mode (mandatory behaviour):** a missing toolchain never fails the run. Fall back to
parse-only, drop every `confidence` to `inferred` or `name-match`, print one warning line, and let
`doctor` say exactly what to install. Never guess silently, never crash.

### 5.3 Data model

**Nodes:** `file`, `module`, `package` (Go), `function`, `class`, `struct`, `method`, `component`,
`hook`, `route`, `task`, `test`.

**Edges:** `imports`, `calls`, `renders`, `extends`, `implements`, `tests`, `decorates`.

**Confidence (every edge):**

| value | meaning |
|---|---|
| `resolved` | The language's own compiler/type checker proved this reference to that declaration |
| `inferred` | Unambiguous by construction (same-module call, explicit import) |
| `name-match` | Same identifier name elsewhere, no proof |
| `unknown` | Only reachable dynamically; reported in `unverified` |

**Risk (assigned to affected nodes; decided 2026-11-30, hop-distance cap included):**

A hop is *proven* when its edge confidence is `resolved` or `inferred`.

- `high` — the node is reached from the change through proven edges only, **and** the nearest
  entry point is **≤ 2 proven hops** away from the node (0 hops = the node is itself an entry
  point). "Reachable at all" is not enough; the distance cap is part of the definition.
- `med` — the node is reached through proven edges only, but no entry point is within 2 proven
  hops.
- `low` — at least one hop on the path from the change to the node is `name-match` or `unknown`.

Rules that apply on top:
- "Exported" alone never makes something an entry point. Library public API counts only as defined
  per language below.
- Fan-in (how many files use a node) and change type (signature change, deletion, body-only) only
  order items **within** a tier. They never move an item to a different tier.
- The change type is shown in the output, so a deleted or re-signatured symbol is visible even when
  it ranks `med`.

Entry points per language. FP = expected false-positive rate in real code:
- **TS/JS**
  - Next.js `app/**/route.{ts,js}` exporting `GET`/`POST`/…, `pages/api/**`, `app/**/page.tsx`,
    only when `next` is a dependency. Route groups `(x)` stripped from the label. FP: low.
  - `X.get|post|put|patch|delete|all("/…", handler)` where the type checker confirms `X` is an
    express/fastify/hono app or router; name-only in plain JS. FP: low with types, medium in
    plain JS.
  - Files named in `package.json` `bin`, files with a shebang, `new Worker(new URL(...))` targets.
    FP: low.
  - Library public API: symbols reachable from `package.json` `exports`/`main`, only when the
    package is not `"private": true`. FP: low.
  - Not an entry point: "every default-exported component" (FP would be very high).
- **Python**
  - `@<x>.route/get/post/put/patch/delete` where `<x>` is assigned from `Flask()`, `FastAPI()`,
    `APIRouter()` or `Blueprint()`; name-only fallback when the assignment cannot be traced.
    FP: low traced, medium name-only.
  - Django `path()`/`re_path()` in `urls.py` resolved to their view, `@api_view`, `.as_view()`.
    FP: low.
  - `@shared_task`, `@app.task`, `@celery.task`, `@dramatiq.actor`. FP: low.
  - `management/commands/*.py` defining `Command(BaseCommand)`, `@click.command/group`,
    `@<typer>.command`, `[project.scripts]`, `if __name__ == "__main__"`. FP: low.
  - `__all__` counts only for a library (pyproject has `[project]` and the symbol is in the
    distributed package). FP: high if applied to app code, so it is not.
- **Go**
  - `func main` in package main; `cmd/**`. FP: none.
  - `HandleFunc`/`Handle`/`GET`/`POST`/`Get`/`Post`/… with a string-literal first argument
    starting with `/` or matching Go 1.22 `"METHOD /path"`. FP: low–medium (name-based, because
    router packages are external).
  - `Register*Server(s, impl)` → every method on `impl`'s type (gRPC). FP: low.
  - Exported identifiers in the root package only for library modules (no `package main` in the
    module). FP: high in apps, so not applied there.

## 6. Commands

```
br changed [--since <ref>] [--lang ts|py|go|all] [--json] [--fail-on none|med|high] [--top N] [--runner-assist]
br uses <symbol|file:line> [--depth N] [--json]
br test [--dry-run] [--changed] [-- <runner args>]
br report [--out blastradius-report.html]
br map [--json]
br doctor
```

(`blastradius` and `br` are the same binary from `package.json` `bin`.)

- `changed` defaults to the working tree vs `HEAD` (staged + unstaged, respecting `.gitignore`);
  `--since main` diffs against that ref.
- Exit codes: `0` nothing meaningful, `1` affected but nothing high, `2` high risk hit, `3` tool
  error. `--fail-on` sets the threshold (default `none`).
- `test --dry-run` prints commands, runs nothing.
- `--runner-assist` lets `br changed` also ask the JS runner's own selector (`jest
  --findRelatedTests`, `vitest related`). This loads project config and adds 1–3 s. `br test`
  always uses runner assist, because the user has asked to run the test runner.
- Runner detection: `package.json` → vitest/jest/playwright/cypress/node:test; Python → pytest
  (`path::Class::test`) or `python -m unittest`; Go → `go test ./pkg1 ./pkg2`.
- `--top N` caps the printed list (default 20); JSON stays complete.

## 7. Technical approach

### 7.1 Shared core

- Node CLI in TypeScript, ESM, package `blastradius`, binaries `blastradius` and `br`. Node >= 20.
- Cache in `.blastradius/cache.json`, per file content hash + adapter version + config hash. Warm
  run under a second.
- Changed symbols: `git diff -U0 <ref> --relative` plus `git status --porcelain` for untracked
  files; map line ranges to the innermost enclosing declaration the adapter reports. Each changed
  symbol records its change type (signature, deletion, body-only). Change type orders items within
  a risk tier and is shown in the output; the tier itself follows the §5.3 hop-distance rule.
- Traversal: reverse BFS over `calls|renders|extends|implements|imports`, cycle-safe, depth 3,
  node budget. Two-tier (see §5.1): the module graph picks candidate files, and symbol-level
  resolution runs only on those.
- Test merging: graph edges from test files to affected modules, plus path conventions, plus the
  runner's own selector when runner assist is on (`br test` or `--runner-assist`). Merge policy:
  - Key every test by normalized relative path (posix, case-folded on Windows) and record its
    `sources` (`graph`, `runner`, `convention`, `setup`), so counts are of unique files.
  - The result is a union. A test the runner selects and we do not is kept at `inferred` with
    reason "selected by <runner>". A test we select and the runner does not is kept.
  - Disagreement only lowers the confidence label; nothing the runner selected is ever dropped.
  - Pytest fixtures matched statically by argument name are `inferred` (§7.3). Anything else
    reachable only via shared setup (autouse fixtures, `setupFiles`, `TestMain`) is `unproven`,
    never dropped.
- Performance: 800 files cold under 6s, warm under 1s, memory under 500 MB.

### 7.2 TypeScript/JavaScript

Compiler API only, no regex: `createProgram` with `allowJs`, `checkJs`, real `tsconfig.json`
(`paths`, `baseUrl`, `moduleResolution`), identity via `getSymbolAtLocation` / `getAliasedSymbol`.
Parse `.ts .tsx .js .jsx .mjs .cjs`.

### 7.3 Python

- Static only: a tiny stdlib-only Python helper invoked once per run that emits JSON. The file list
  is sent on stdin (Windows caps command lines at 32,767 characters); only cache misses are sent.
- **HARD RULE: never import, exec or run the analysed project's Python.** `ast.parse` only.
- The helper always runs as `<python> -I -S helper.py`. `-I` stops a project file such as
  `json.py` from shadowing the stdlib; `-S` skips `site`, so `.pth` files in a venv cannot run
  code.
- Interpreter resolution: `BLASTRADIUS_PYTHON` if set; on Windows, `py -3` first, then `python`;
  elsewhere `python3`, then `python`. If a candidate resolves to the Microsoft Store stub under
  `WindowsApps`, it is reported as "python unavailable" and **never executed**. With no usable
  interpreter, the adapter runs in degraded mode (§5.2).
- Pytest fixtures (decided 2026-11-30):
  - `inferred`: a test function's argument name matched to a fixture defined in the same file or
    in a `conftest.py` in the same or a parent directory, including fixtures requested by other
    fixtures and the fixture body's own transitive calls.
  - `unknown` (goes to `Can't prove`): fixture overrides (same name defined at more than one
    level), parametrised fixtures, and `request.getfixturevalue()`.
- Module identity from root; honour `src/` layout, `__init__.py`, namespace packages, conftest
  boundaries.
- Resolved: same-module calls; `from mod import fn` + `fn()`; `import mod` + `mod.fn()` when `fn`
  is top level; `self.method()`/`super()` within the hierarchy; relative imports.
  Inferred: `__init__.py` re-exports, `from x import *` (mark the star import unknown), imports
  inside functions/`try`, aliasing.
- Unknown: `getattr`, `globals()[x]`, `importlib.import_module(var)`, plugin registries,
  string-keyed handler dicts, `functools.partial`, Celery `.delay()` by name, fixture overrides,
  parametrised fixtures, `request.getfixturevalue()`.

### 7.4 Go

- Package graph: `go list -e -json=ImportPath,Dir,Name,Imports,TestImports,XTestImports,GoFiles,TestGoFiles,XTestGoFiles,Error ./...`
  — no `-deps` (decided 2026-11-30). The core computes reverse edges from `Imports` itself, so the
  standard library and third-party packages are not needed in the output.
- Every `go` invocation sets all three of `GOTOOLCHAIN=local`, `GOPROXY=off` and
  `GOFLAGS=-mod=readonly`, always together. The no-network guarantee depends on the combination:
  `GOPROXY=off` blocks module downloads, `-mod=readonly` blocks go.mod/go.sum rewrites, and
  `GOTOOLCHAIN=local` blocks the automatic toolchain download that Go 1.21+ attempts when go.mod
  asks for a newer version.
- If `go list` fails (modules not vendored/downloaded): do **not** run `go mod download`; fall back
  to parse-only and report the degradation.
- Symbol level: a small Go helper using `go/parser` + `go/types` over the package set, emitting
  JSON (declarations, calls with resolved objects, `_test.go` symbols, unresolved dispatch sites).
- Report package and symbol granularity separately. Never present a package as a function.
- Blind spots: interface method dispatch, `reflect`, plugin loading, files excluded by build tags.

### 7.5 Later adapters (design against these, do not build now)

Rust: `cargo metadata --offline` + `cargo check --message-format=json`; macro/trait-object blind
spots. Java/Kotlin: `jdeps` + build-tool dependency tree; runtime-wiring blind spots.

## 8. Non-goals (v1)

- Rust, Java/Kotlin, Ruby, PHP, C#, C/C++ (v1.1/v2)
- Coverage fusion — the planned recall fix (`lcov.info`, `coverage json`, `go test -coverprofile`).
  Design the `tests` edge so it upgrades without redesign.
- Real Python type checking (no mypy/pyright), virtualenv resolution, module downloads
- Any network call, telemetry, account, login, or AI/LLM at runtime
- Modifying the user's code, opening PRs, pushing anything
- Private repo URLs, monorepo orchestration, a hosted web app

## 9. Milestones and acceptance criteria

| # | Milestone | Acceptance |
|---|---|---|
| M0 | Skeleton | Package, CLI parsing, `--version`, `doctor` stub, `bin` entries for `blastradius` and `br` |
| M1 | Shared core + discovery | `doctor` on a polyglot fixture lists correct per-language counts; survives a syntax-error file in each language |
| M2 | TypeScript adapter | Fixture with barrel re-export, `@/` alias, JSX component, `obj[key]()`: first three `resolved`, last in `unverified` |
| M3 | Python adapter | `src/` layout, `__init__.py` re-exports, relative import, class method, one conftest fixture matched by argument name, one `getattr()`, one `request.getfixturevalue()`: first four correct, the fixture edge `inferred`, last two in `unverified` with reasons; a Store-stub-only machine reports "python unavailable" and runs degraded |
| M4 | Go adapter | Two packages + `_test.go`, one interface call, one `reflect` call: package graph correct, both dynamic cases `unverified`; run still works with `go` absent (degraded banner) |
| M5 | Changed | Correct symbols for staged, unstaged and untracked edits in all three languages |
| M6 | Affected + risk | Reproduces `calculateTotal ← placeOrder ← POST /api/checkout` (TS), `calculate_total ← place_order ← @router.post view` (Py), `cart.Total ← api.checkoutHandler ← router` (Go), all ranked `high` |
| M7 | Tests | Runner detection + selection for vitest/jest/node:test/playwright/cypress, pytest/unittest, `go test`. **Unit runners** (vitest, jest, node:test, pytest, unittest, go test): every printed command really runs and passes. All runner modes that load config, import modules or build the project follow the runner gate rule (§4.3). **Collection:** pytest uses `pytest --collect-only`, Go uses `go test -list`; entries carry `"validated": "collected"`, and pytest's collected node IDs supply the real Python denominator (`testsTotalSource: "collected"`). `go test -list` compiles the package and runs `init()`; if the build fails (e.g. cold module cache under `GOPROXY=off`), the entry stays in the list with `"validated": "none"` and a `validatedReason`, and is never retried in a way that touches the network. **Playwright:** the emitted command is validated with `playwright test --list <files>` (gated: it loads `playwright.config`); its output supplies the real Playwright denominator in "X of Y"; results are cached per file content hash; entries carry `"validated": "list"` (or `"none"` when the gate was closed). **Cypress:** path check only — every `--spec` path exists and a `cypress.config.*` is present; no `cypress verify`, no run; entries carry `"validated": "paths"` and the terminal output labels them `unvalidated`. Both e2e runners print a note that a running app is required. M7 is not met for Playwright or Cypress unless every entry's `validated` label matches what was actually checked |
| M8 | Report + JSON | HTML matches `docs/blastradius-output-mockup.html` and opens offline; JSON validates against a committed schema |
| M9 | Honest accuracy run | One real repo per language (offline test suite, green on Windows); ≥30 automatically generated mutants per language; for each mutant, the full suite runs and is compared with the baseline run; predicted vs truly-failing tests; precision/recall published per language with misses explained |

## 10. Verification requirements

- Every milestone ships with tests runnable by one command on Windows.
- Fixtures in `test/fixtures/{ts,py,go}-*` assert the exact expected graph as JSON.
- `scripts/measure.mjs` (per language) prints: predicted tests, truly failing tests, hits, misses,
  false alarms, precision, recall. These numbers go in the README per language, with misses
  explained.
- Mutation harness (decided 2026-11-30): `measure.mjs` generates ≥30 mutants per language
  automatically (for example: flip a returned boolean, off-by-one in a comparison, swap two
  arguments, replace a returned value with a constant). Each mutant is applied to a clean
  checkout. The full suite runs once at baseline and once per mutant. "Truly failing" means tests
  that pass at baseline and fail with the mutant. Mutants that no test catches are reported
  separately and excluded from recall. Flaky tests (failing at baseline, or failing differently
  across two baseline runs) are excluded and listed.
- The three target repos are chosen before M2 starts, so the harness can be designed early.
- No accuracy claim without that output.

## 11. Constraints

- Small focused modules, one job each, each with a test.
- Dependencies: `typescript` required; other runtime deps zero if possible, each justified in one
  line. Python helper: stdlib only. Go helper: stdlib + `go/types` only.
- **Safety: never execute analysed code.** No `eval`, no importing/exec'ing the target project, no
  network. External processes allowed: `git`, the read-only Python helper (`-I -S`, never the
  WindowsApps Store stub), `go list`/`go build` with `GOTOOLCHAIN=local GOPROXY=off
  GOFLAGS=-mod=readonly` always set together, and the project's own test runner only when the user asks — always with argument
  arrays, never string concatenation.
- Runner modes that load config, import modules or build the project follow the runner gate rule
  in §4.3.
- Respect `NO_COLOR`; handle non-TTY; no ANSI when piped.
- Survive: 0-commit repo, missing tsconfig/pyproject/go.mod, no tests, syntax errors, missing
  toolchains.
- Nothing is committed or pushed without the owner's approval.

## 12. Definition of done

1. `br changed` prints the §4.1 output in under 3s on a TS, a Python and a Go project.
2. `br report` writes one offline HTML file with the chart, for each language.
3. `br test` runs only the affected tests and they pass, for each language.
4. `--fail-on high` returns exit 2 for a public-API change reaching a route/handler/main.
5. `scripts/measure.mjs` produces real precision/recall per language from ≥30 mutants against a
   real repo; the numbers are in the README with misses explained.
6. README documents confidence levels, degraded mode, the per-language `Can't prove` categories,
   and names the existing tools whose jobs we are not replacing.

## 13. Release and publishing policy

Nothing is published during v1 development. The tool must be fully usable without a registry:

| Run style | Command | Needs npm publish? |
|---|---|---|
| Inside the repo | `npx . changed` | no |
| Global symlink | `npm link` then `br changed` | no |
| Shareable tarball | `npm pack` then `npm i -g blastradius-0.1.0.tgz` | no |
| From the registry | `npx blastradius changed` | yes |

Rules:
- `package.json` must declare `bin: { "blastradius": "./dist/cli.js", "br": "./dist/cli.js" }`
  from M0 onward, so local and published experiences are identical.
- Publishing to npm is the owner's decision alone, taken after M9 (the accuracy numbers exist).
  No agent may run `npm publish`, `npm login`, or create a placeholder package without explicit
  instruction in that session.
- Version stays `0.1.0` until `1.0.0`, which requires M9's measured precision/recall in the README.
- The npm account, 2FA and publish command belong to the owner; the agent prepares everything and
  hands over one command.
- `.blastradius/` cache is gitignored; `blastradius-report.html` is gitignored by default with a
  documented flag to keep it.
