# blastradius

[![test](https://github.com/Its-amanjha/blastradius/actions/workflows/test.yml/badge.svg)](https://github.com/Its-amanjha/blastradius/actions/workflows/test.yml)

**It tells you what you broke.**

`blastradius` is a command-line tool for the moment after you edit code and before you commit.
You run one command, and it reports:

1. **What depends on your change**, ranked by risk, with the chain of calls that connects them
   (`HIGH placeOrder() calls calculateTotal, reached by POST /api/checkout`).
2. **Which tests to run** instead of the whole suite, as copy-ready commands.
3. **What it could not prove**, such as dynamic dispatch, `getattr`, `obj[key]()` or reflection,
   listed explicitly instead of silently dropped.

It works on **TypeScript, JavaScript, Python and Go** in one pass. No server, no account, no
network access, no AI at runtime.

> **Status: pre-alpha, under active development.** The CLI skeleton, the analysis helpers and
> the output renderers exist; `br changed` does not work end to end yet. See [Status](#status).

---

## Example (target output)

```
$ br changed

3 files changed since HEAD~1
  src/lib/cart.ts
  src/lib/pricing.ts
  src/components/CheckoutButton.tsx

Blast radius: 5 symbols across 5 files   [typescript]

  HIGH  placeOrder()      src/api/orders.ts:41            calls calculateTotal
        reached by POST /api/checkout  route.ts:9
  HIGH  useCart()         src/hooks/useCart.ts:22         calls calculateTotal
  MED   invoicePdf()      src/lib/invoice.ts:88           calls calculateTotal
  MED   OrderSummary()    components/OrderSummary.tsx:30  renders useCart
  LOW   formatCurrency()  src/lib/format.ts:12            name match only (guess)

Tests to run: 3 of 214
  src/lib/cart.test.ts        imports cart.ts          proven
  src/hooks/useCart.test.tsx  imports useCart.ts       proven
  e2e/checkout.spec.ts        hits POST /api/checkout  unproven

Can't prove (2)
  src/workers/report.worker.ts:63  call via string key
  src/legacy/discounts.js          plain JS, no types
```

The same analysis is also available as JSON (`--json`, validated by
[`schema/report.schema.json`](schema/report.schema.json)) and as a self-contained offline HTML
chart (`br report`).

## Try it today

Requirements: Node ≥ 20 and git. Python 3 and Go are optional; without them, those languages run
in a reduced-precision mode.

```bash
git clone https://github.com/Its-amanjha/blastradius.git
cd blastradius
npm ci
npm run build
node dist/cli.js doctor        # shows which toolchains were found
npm link                       # optional: installs the `blastradius` and `br` commands
```

`br changed`, `br uses`, `br map`, `br report`, `br test` and `br doctor` work today for
TypeScript, JavaScript, Python and Go.

## Commands

| Command | Does |
|---|---|
| `br changed [--since <ref>] [--json] [--fail-on none\|med\|high]` | Analyse uncommitted changes (or changes since a ref) |
| `br uses <symbol\|file:line>` | What depends on one symbol |
| `br test [--dry-run]` | Run only the affected tests |
| `br report [--out file.html]` | Write the offline HTML chart |
| `br map [--json]` | The whole dependency map |
| `br doctor` | Show the detected environment |

Exit codes: `0` nothing meaningful affected, `1` affected but nothing high, `2` high risk hit,
`3` tool error. `--fail-on high` makes it usable as a pre-commit hook or CI gate.

## How it works

One language-neutral core and one adapter per language:

| Language | Analysis | Fidelity |
|---|---|---|
| TypeScript / JavaScript | TypeScript compiler API (`typescript@6`, bundled) | high |
| Python | Python's own `ast` module, in a small read-only helper (`python -I -S`) | medium |
| Go | `go list` (package graph) + a stdlib-only `go/types` helper | high |

Every link carries a **confidence**: `resolved` (proved by the compiler or type checker),
`inferred` (unambiguous by construction), `name-match` (same name, no proof, labelled as a guess)
or `unknown` (only reachable dynamically, reported under "Can't prove").

Risk is **high** only when an entry point (route, handler, `main`, task, CLI command) is at most
two proven hops away; **med** for other proven dependents; **low** when any hop is a guess.

Safety: blastradius never executes the code it analyses, never runs `go mod download` (every Go
call sets `GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-mod=readonly`), and never touches the network.
Your test runner is invoked only when you run `br test` or pass `--runner-assist`.

Using it in hooks and CI: [`docs/usage.md`](docs/usage.md). Data formats: [`docs/CONTRACTS.md`](docs/CONTRACTS.md).

### What "Can't prove" means, per language

blastradius never silently drops a link it can't follow. These are listed under "Can't prove"
(and in the JSON `unverified` list), so you know where to look by hand:

| Language | Listed as "Can't prove" |
|---|---|
| TypeScript / JavaScript | calls through a string key (`obj[key]()`), `import(expr)` and `require(expr)` with a computed path, unresolved relative imports |
| Python | `getattr(...)` calls, `globals()[...]`, `importlib.import_module(var)`, `exec`/`eval`, `request.getfixturevalue(...)`, overridden or parametrised pytest fixtures, Celery tasks called by name (`.delay()`), method calls on a receiver whose type can't be proven |
| Go | interface method calls, `reflect` dispatch (`Call`, `MethodByName`, `Method`), `plugin.Open`, `map[string]func` dispatch |

Name-only matches are never presented as facts: they appear as **low** risk with the reason
"name match only (guess)".

### Degraded mode

A missing toolchain never fails a run. Without Python or Go, that language falls back to reading
imports line by line: import links become `inferred`, calls become `name-match` guesses, and one
warning line says so. `br doctor` shows what was found and what to install.

To point blastradius at a specific interpreter or Go binary, set `BLASTRADIUS_PYTHON` or
`BLASTRADIUS_GO`. When set, they're authoritative: a missing path means "unavailable", which is
also how you force degraded mode on purpose.

## Status

| Milestone | State |
|---|---|
| M0 CLI skeleton (`--version`, `--help`, `doctor`) | ✅ done |
| M1 Core: discovery, git diff, graph, traversal | ✅ done |
| M2 TypeScript adapter | ✅ done: compiler-API graph, entries, change detection, monorepos (workspaces, project references, nested tsconfigs) |
| M3 Python adapter | ✅ done: imports, calls, pytest fixtures, routes/tasks/CLI entry points, change detection, degraded mode without Python |
| M4 Go adapter | ✅ done: package and symbol graph, offline (cold module cache works), degraded mode without Go |
| M5 `br changed` | ✅ done for TypeScript, Python and Go. Warm: 1.7 s (small TS project), 3.8 s (date-fns), 4.0 s (werkzeug), 3.4 s (echo); peak memory 95–458 MiB |
| M6 Risk ranking | ✅ ranking, why phrases and package roll-up done, verified on all six answer keys (end to end with M5) |
| M7 Test selection and runners | ✅ done: 8 runners, gated validation, merged sources; every printed command runs as printed (verified on date-fns, werkzeug, echo) |
| M8 Report + JSON | ✅ text, JSON (schema-valid) and HTML output wired into the CLI |
| M9 Measured accuracy on real repositories | 🔨 harness part 1 done: 30+ mutants per repo with ground-truth failures (date-fns, werkzeug, echo); precision/recall next |

No accuracy claims are made until M9 publishes measured precision and recall per language.

## Prior art

"Run only affected tests" is not a new idea, and blastradius does not replace these tools:

| Tool | Covers |
|---|---|
| `jest --findRelatedTests`, `vitest related` | JS test files via the static import graph |
| `pytest-testmon` | Python test selection via coverage |
| `nx affected`, `turbo --affected` | Monorepo project/task level |
| Bazel `rdeps`, Gradle, Develocity PTS | Build-graph and learned selection |
| `go test` cache | Go package-level reuse |

What blastradius adds: one tool across languages, the **why** behind every result with a risk
ranking, an explicit "Can't prove" list, and zero configuration.

## Development

```bash
npm test                                            # build + all unit tests
python -I -S -m unittest discover -s helpers/py/tests
cd helpers/go && go test ./...                      # needs Go on PATH
```

Layout: `src/` (CLI, core, renderers, adapters), `helpers/py` and `helpers/go` (language
helpers), `schema/` (JSON Schema), `test/fixtures/` (small projects with hand-written expected
results), `test/unit/` (tests), `docs/` (spec and contracts).

## License

Not chosen yet.
