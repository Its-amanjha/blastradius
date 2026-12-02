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

> **Status: 1.0.2, on npm as [`@its-amanjha/blastradius`](https://www.npmjs.com/package/@its-amanjha/blastradius).** Every command works for TypeScript, JavaScript, Python and Go, and its
> accuracy is [measured on real repositories](#measured-accuracy). See [Status](#status).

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
npm install -g @its-amanjha/blastradius   # installs the br and blastradius commands
br doctor                                 # shows which toolchains were found
br changed                                # what your uncommitted change affects
```

Or from source:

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
| `br coverage collect [--lang ts|py|go]` | Run the test suite once and record which tests ran which lines (optional, see below) |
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

**Coverage fusion (optional).** Some links can't be followed statically: pytest fixtures,
interface calls, reflection, string registries. `br coverage collect` runs your test suite once
(coverage.py contexts for Python, one profile per package for Go, one V8 run per test file for
Vitest or Jest) and writes `.blastradius/coverage-map.json`. From then on, `br changed` also
suggests every test that executed a changed line, with the reason `covers <file>:<line>`.
Coverage only adds tests; it never removes one. `br changed` only reads the map, never runs
anything, and ignores a map recorded for different file contents (one warning line). Collection
installs nothing: it needs coverage.py and pytest, Go, or Vitest (with `@vitest/coverage-v8`)
or Jest already installed. It costs one full test run (aiohttp: 8.5 minutes).

Using it in hooks and CI: [`docs/usage.md`](docs/usage.md). Error messages and fixes: [Troubleshooting](docs/usage.md#troubleshooting). Data formats: [`docs/CONTRACTS.md`](docs/CONTRACTS.md).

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

### Large repositories

blastradius never hangs. A run that passes 180 s or 1.5 GiB stops, returns what it finished, and
says in one warning line how many files it didn't analyse, so a partial answer is never shown as
a complete one. In a terminal, runs longer than 5 s print progress on stderr. To trade
completeness for speed on purpose, set `BLASTRADIUS_MAX_FILES`, `BLASTRADIUS_BUDGET_MS` or
`BLASTRADIUS_BUDGET_RSS_MIB`. In TypeScript and JavaScript repositories with 4,000 or more source
files, `br changed` follows callers hop by hop and checks only files that mention a changed
symbol's name. Measured on Windows, with every answer complete:

| Edit | Files in repo | First run | Cached run | Peak memory | Blast radius |
|---|---:|---:|---:|---:|---|
| Node.js `normalizeEncoding` | 57,000 | 105 s | 4 s | 1.0 GiB | 412 symbols, 373 files |
| Material UI `Button` | 42,000 | 111 s | 5 s | 1.3 GiB | 589 symbols, 520 files |
| Material UI `useMediaQuery` | 42,000 | 44 s | 4 s | 1.3 GiB | 55 symbols, 47 files |

## Status

| Milestone | State |
|---|---|
| M0 CLI skeleton (`--version`, `--help`, `doctor`) | ✅ done |
| M1 Core: discovery, git diff, graph, traversal | ✅ done |
| M2 TypeScript adapter | ✅ done: compiler-API graph, entries, change detection, monorepos (workspaces, project references, nested tsconfigs) |
| M3 Python adapter | ✅ done: imports, calls, pytest fixtures, routes/tasks/CLI entry points, change detection, degraded mode without Python |
| M4 Go adapter | ✅ done: package and symbol graph, offline (cold module cache works), degraded mode without Go |
| M5 `br changed` | ✅ done for TypeScript, Python and Go. Warm, right after an edit: 0.6–1.2 s on small projects, 1.2 s (date-fns), 1.2 s (werkzeug), 2.9 s (echo), measured on a busy machine; peak memory 95–458 MiB |
| M6 Risk ranking | ✅ ranking, why phrases and package roll-up done, verified on all six answer keys (end to end with M5) |
| M7 Test selection and runners | ✅ done: 8 runners, gated validation, merged sources; every printed command runs as printed (verified on date-fns, werkzeug, echo) |
| M8 Report + JSON | ✅ text, JSON (schema-valid) and HTML output wired into the CLI |
| M9 Measured accuracy on real repositories | ✅ measured on four real repositories (see below) |

## Measured accuracy

Measured on **2026-12-01** by deliberately breaking real code and checking which tests really
fail. The static numbers were re-run on the same bugs on 2026-12-03 (Python, TypeScript) and at commit
`7b9f3a1` (Go).

**Method.** For each repository, a seeded script makes 30+ small, realistic bugs, one at a time,
each inside a real function: a flipped comparison, a swapped `+`/`-`, a flipped boolean, a return
value replaced by a constant, a negated condition, or a removed statement. For each bug, the full
test suite runs (twice at baseline, to exclude flaky tests). The test files that newly fail are the
ground truth. Then `br changed --json` runs on the same edit, and its "Tests to run" are compared
with that ground truth, at file level (Go: package level). Bugs that no test catches are left out.

| Language | Repository (commit) | Bugs scored | Precision | Recall | Changed function found |
|---|---|---|---|---|---|
| Go | [labstack/echo](https://github.com/labstack/echo) (`59aacdd`) | 27 | **1.00** | **0.77** | 26/27 |
| TypeScript | [date-fns/date-fns](https://github.com/date-fns/date-fns) (`a9739fb`) | 25 | **0.62** | **0.89** | 24/25 |
| Python | [pallets/werkzeug](https://github.com/pallets/werkzeug) (`0f43c6e`) | 19 | **0.78** | **0.88** | 13/19 |
| Python | [aio-libs/aiohttp](https://github.com/aio-libs/aiohttp) (`f6bd242`) | 28 | **0.62** | **0.78** | 28/28 |

*Precision:* of the tests blastradius suggested, the share that really failed. A test file the
suite skipped entirely (aiohttp's benchmarks, skipped because their plugin isn't installed) never
ran, so suggesting it is neither right nor wrong and it is left out. *Recall:* of the
tests that really failed, the share blastradius suggested.

**What the misses were.** Every missed test was classified:
- **aiohttp** (recall 0.78) is the hardest case on purpose: every test goes through pytest
  fixtures, most of them from the `pytest-aiohttp` plugin, which lives outside the project. Recall
  doubled from 0.27 once `web.Application()` (a class re-exported by an imported module) was
  followed, and precision went from 0.24 to 0.47 once a bare `next(...)` stopped matching methods
  named `next`, and raising an exception subclass stopped counting as a call to its inherited
  `__repr__`. Recall then rose to 0.68 once attribute annotations (`_info: "Info | None"`),
  copies (`info = self._info`) and property reads (`request.match_info`, `@reify`) were
  followed, and to 0.70 with factory return types (`def make_mocked_request(...) -> Request`).
  Precision reached 0.50 once `test_*.py` files outside pytest's `testpaths` (the package's
  own `aiohttp/test_utils.py`) stopped being suggested as tests, and files pytest would not
  collect (`tests/isolated/check_*.py`) stopped too. Method return types
  (`self.multipart() -> MultipartReader`), walrus bindings and `isinstance` checks took recall to
  0.78 and precision to 0.53. werkzeug's precision rose from 0.66 to 0.75 the same way. For comparison, an
  earlier static tool published a recall of 0.167 on this kind of fixture-heavy suite.
- **werkzeug:** precision 0.78, recall 0.88. Part of the earlier gap was the scoring itself: a
  failing test in a class (`tests.test_debug.TestDebugRepr`) was mapped to a file that doesn't
  exist, so a correct suggestion of `tests/test_debug.py` counted as a miss. 6 of the 19 bugs
  left the file as invalid Python (the bug generator removed a whole function body), so
  blastradius correctly fell back to the whole file.
- **date-fns:** most of the bugs were in parser classes called through a shared base class and a
  table of parsers keyed by format letter. blastradius now reads the literal format strings a
  test passes and drops a test only when none of its keys can reach the changed parser, which
  cut wrong suggestions from 74 to 20 (precision 0.31 to 0.62) without losing a real failure.
  Most of the 20 left come from tests whose format strings are expanded at runtime from locale
  settings, which reading the code can't bound.
- **echo:** 8 misses. 7 of them are server start-up and timeout tests in another package
  (`TestStartConfig_*`) that have no code path to the changed function: they failed during the
  test run for timing reasons, not because of the bug. The 8th is a real call through a router
  field that can be swapped at runtime, so it can't be proven. Without the timing failures, echo
  recall is 27 of 28.

**With coverage fusion.** After one `br coverage collect`, the same bugs scored again (measured
at commit `8612ae6`, before the static changes above):

| Repository | Precision | Recall |
|---|---|---|
| aiohttp | 0.35 → 0.60 | 0.24 → **0.99** |
| werkzeug | 0.59 → 0.58 | 0.79 → 0.85 |

On aiohttp, misses fell from 63 to 1, including all 22 that came through fixtures. The cost is
more suggested tests that didn't fail (37 → 55), because a test that ran a line doesn't always
check it.

**Depth.** Callers are followed 3 calls deep by default. Measured at 4 and 5 calls deep,
recall rose a little (date-fns 0.89 to 0.97) but wrong suggestions more than doubled (date-fns
23 to 54), so 3 stays the default.

**Caveats.** These are 99 bugs across four repositories, so small samples. They're file-level
numbers: blastradius suggests test files, not individual test functions. The static numbers are without coverage, the default.

**Reproduce it:** the harness is in [`scripts/measure/`](scripts/measure/). Point
`BLASTRADIUS_M9_ROOT` at clones of the four repositories at the commits above, then run
`node scripts/measure/measure.mjs` (bugs and ground truth), `node scripts/measure/predict.mjs`
(blastradius's predictions) and `node scripts/measure/score.mjs --out <dir>` (the table above).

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

[MIT](LICENSE)
