# Contracts

Data formats shared by the core, the language adapters, the helpers and the renderers.
Change them only together with every component that reads or writes them.

The TypeScript types are in `src/core/model.ts` and `src/core/adapter.ts`. Those files are the
source of truth for field names.

---

## C1. Node ids (from `model.ts`)

| Node | Id | Example |
|---|---|---|
| file / module | posix path | `src/lib/cart.ts` |
| symbol | `<file>#<qualname>` | `src/lib/cart.ts#calculateTotal`, `shop/cart.py#Cart.total` |
| Go package | `pkg:<module-relative dir>` | `pkg:internal/cart` |
| Go symbol | `<file>#<Name>` or `<file>#<Type>.<Method>` | `internal/cart/cart.go#Cart.Total` |
| route (synthetic) | `route:<label>` | `route:POST /api/checkout` |

Edge direction: `from` **depends on** `to`. "placeOrder calls calculateTotal" is
`{from: "...#placeOrder", to: "...#calculateTotal", kind: "calls"}`.

---

## C2. Fixture format (`test/fixtures/<lang>-<name>/`)

Each fixture is a tiny, self-contained project that needs **no install** (no node_modules, no
venv, no module downloads). Next to the project files sits `expected.json`:

```json
{
  "fixture": "ts-basic",
  "language": "typescript",
  "covers": ["M2: barrel re-export", "M2: @/ alias"],
  "nodes": [ { "id": "src/lib/cart.ts#calculateTotal", "kind": "function", "exported": true } ],
  "edges": [ { "from": "src/api/orders.ts#placeOrder", "to": "src/lib/cart.ts#calculateTotal",
               "kind": "calls", "confidence": "resolved" } ],
  "entries": [ { "id": "src/app/api/checkout/route.ts#POST", "kind": "route", "label": "POST /api/checkout" } ],
  "unverified": [ { "file": "src/registry.ts", "line": 12, "reasonContains": "obj[key]" } ],
  "scenarios": [
    { "name": "change calculateTotal body",
      "change": { "file": "src/lib/cart.ts", "symbol": "calculateTotal", "changeType": "body" },
      "affected": [ { "id": "src/api/orders.ts#placeOrder", "distance": 1, "risk": "high" } ],
      "tests": [ { "file": "src/lib/cart.test.ts", "confidence": "resolved" } ] }
  ]
}
```

Rules:
- `nodes` / `edges` list **every symbol-level node and edge between project files**. That is
  the exact graph. Do not list stdlib or third-party nodes.
- A symbol absent after the edit (deleted, or the old name of a rename) has `changeType: "deleted"`.
- `unverified` lists every expected `Can't prove` item. `reasonContains` is a case-insensitive
  substring.
- `scenarios` drive M5–M7 later. Risk: an entry point within ≤ 2 proven hops gives
  high.
- Every fixture set includes one file with a **syntax error** (M1: the run must survive it) and
  one directory whose name contains a **space**.
- Expected values are written by hand from reading the fixture, never by running a tool.

---

## C3. Python helper I/O (`helpers/py/br_ast.py`)

Invocation (by the Node adapter, later): `<python> -I -S helpers/py/br_ast.py`, with JSON on
stdin, JSON on stdout, exit 0 even when some files fail to parse. Stdlib only, Python ≥ 3.9
syntax in the helper itself.

stdin:
```json
{ "root": "C:/abs/project", "files": ["shop/cart.py", "tests/conftest.py"] }
```

stdout. **Per-file syntactic facts only.** No cross-file resolution; the Node side does that,
so results stay cacheable per file hash:
```json
{ "helper": "br_ast", "version": 1, "python": "3.13.14",
  "files": [ {
    "file": "shop/cart.py",
    "error": null,
    "decls":   [ { "qualname": "Cart.total", "name": "total", "kind": "method",
                   "line": 54, "endLine": 60, "decorators": ["property"],
                   "params": ["self"], "bases": [], "signature": "total(self)" } ],
    "imports": [ { "line": 1, "module": "shop.pricing", "level": 0,
                   "names": [ { "name": "rate", "asname": null } ], "star": false,
                   "scope": "module" } ],
    "calls":   [ { "line": 57, "scope": "Cart.total", "callee": "calculate_total" } ],
    "assigns": [ { "line": 3, "name": "router", "value": "APIRouter" } ],
    "dunderAll": ["calculate_total"],
    "mainBlock": false,
    "dynamic": [ { "line": 63, "scope": "<module>", "reason": "getattr" } ]
  } ] }
```

- `kind`: `function` | `async_function` | `class` | `method`.
- `decorators`: dotted source text without `@` and without call args (`router.post`, `app.task`).
  Put the first positional string argument in `decoratorArgs` when present:
  `"decoratorArgs": {"router.post": "/api/checkout"}`.
- `callee`: dotted source text of the called expression (`mod.fn`, `self.save`, `super().x`
  becomes `super.x`). Calls whose callee is not a dotted name are `"callee": null` and also
  appear in `dynamic`.
- `scope` of imports: `module` | `function` | `try` | `if`.
- `dynamic.reason` values: `getattr`, `globals-subscript`, `importlib-var`, `getfixturevalue`,
  `subscript-call`, `star-import`, `exec-eval`.
- `error`: `{"line": 3, "msg": "invalid syntax"}`, with the other lists empty.
- Output sorted: files by path; lists by line, then column.
- `signature`: canonical text of the def line (name, params with defaults/annotations,
  return annotation). The body is excluded. Used to tell signature changes from body changes.
- Additive fields (all optional): stdin `"sources": {"<path>": "<text>"}` parses that text instead of
  the file on disk; `calls[].args`/`keywords`, `calls[].inMainBlock`, `decoratorKeywords`,
  `decoratorLines`, `dunderAllLine`, `mainBlockLine`.

---

## C4. Go helper I/O (`helpers/go/`, binary `brgo`)

Stdlib only (`go/parser`, `go/ast`, `go/types`, `go/token`, `encoding/json`). Own `go.mod`
(module `blastradius/brgo`, `go 1.21`). Built once by the Node side into a user cache dir.
JSON on stdin, JSON on stdout.

stdin (the Node side gets this from `go list -e -json=...`):
```json
{ "root": "C:/abs/svc", "modulePath": "example.com/svc",
  "packages": [ { "importPath": "example.com/svc/internal/cart", "dir": "C:/abs/svc/internal/cart",
                  "name": "cart", "goFiles": ["cart.go"], "testGoFiles": ["cart_test.go"],
                  "xTestGoFiles": [], "imports": ["fmt"] } ] }
```

stdout:
```json
{ "helper": "brgo", "version": 1, "go": "go1.27.4",
  "packages": [ {
    "importPath": "example.com/svc/internal/cart",
    "errors": [],
    "decls": [ { "id": "internal/cart/cart.go#Total", "name": "Total", "kind": "func",
                 "file": "internal/cart/cart.go", "line": 15, "endLine": 30,
                 "exported": true, "test": false, "signature": "func Total(items []Item) int" } ],
    "refs":  [ { "from": "internal/api/handler.go#checkoutHandler", "to": "internal/cart/cart.go#Total",
                 "kind": "call", "file": "internal/api/handler.go", "line": 41,
                 "resolution": "types" } ],
    "registrations": [ { "file": "internal/api/router.go", "line": 22, "call": "HandleFunc",
                         "pattern": "POST /checkout", "handler": "internal/api/handler.go#checkoutHandler" } ],
    "grpc": [ { "file": "cmd/server/main.go", "line": 30, "register": "RegisterCartServer",
                "implType": "internal/api/grpc.go#cartServer" } ],
    "dynamic": [ { "file": "internal/dispatch/handlers.go", "line": 63, "reason": "interface-call" } ],
    "mainFunc": null
  } ] }
```

- **Lenient type checking**: type-check the module's own packages in dependency order. The
  importer returns already-checked in-module packages and **empty stub packages** for anything
  outside the module. Collect type errors into `errors` and keep going. Never read the module
  cache, never run `go` subprocesses.
- `kind`: `func` | `method` | `type` | `var` | `const`. A method id is `<file>#<Type>.<Method>`.
- `refs.resolution`: `types` (go/types resolved it) or `syntax` (matched `pkg.Ident` via import
  alias only).
- `dynamic.reason`: `interface-call`, `reflect`, `plugin`, `map-func-dispatch`.
- `registrations`: calls named `HandleFunc|Handle|GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete`
  whose first argument is a string literal starting with `/` or matching `"METHOD /path"`.
- Files with syntax errors: report in `errors`, skip them, continue.
- Sorted output, paths posix and relative to `root`.
- Optional stdin field `"sources": {"<path>": "<text>"}`: parse that text instead of the file on
  disk (used by `changedSymbols` for edited and deleted files). Nothing is written to the project.

---

## C5. Renderer contracts

All renderers take a `Report` (`src/core/model.ts`) and return a string. They do no I/O, no
analysis, and contain no language-specific code (the language is an opaque string; branching on
`granularity` is allowed).

| Module | Signature |
|---|---|
| `src/render/color.ts` | `shouldUseColor(opts: { isTTY: boolean; env: Record<string, string \| undefined> }): boolean` |
| `src/render/text.ts` | `renderText(report: Report, opts: { color: boolean; top: number }): string` |
| `src/render/json.ts` | `renderJson(report: Report): string` (deterministic key order + sorting, trailing newline) |
| `src/render/html.ts` | `renderHtml(report: Report): string` (one self-contained document) |

Text-output rules:
- Confidence labels in the tests list: `resolved` → `proven`, `inferred` → `inferred`,
  `name-match` / `unknown` → `unproven`. If `validated === "paths"`, append `unvalidated`.
- Language tag: one language in `source.languages` gives `[that]`; more than one gives `[mixed]`.
- Header count: symbol granularity prints "N symbols across F files"; package granularity prints
  "N packages across M modules".
- `--top N` caps the affected list (and prints "… and K more"). JSON is never capped.
- Color only when `shouldUseColor` says so. `NO_COLOR` (any value) or non-TTY means no ANSI.

Sample inputs: `test/samples/report-{ts,py,go}.json`. They are the reference inputs for the renderer tests.

---

## C6. Clarifications (2026-11-30). These override C1–C5 where they differ

Fixture answer keys (C2):
1. `nodes` and `edges` may carry `line` (and edges `file`). Adopted for all languages.
2. `entries` carry `file` + `line`: the **registration site** (decorator line, `path(...)` line,
   `HandleFunc` line, route file export line). Matches `EntryInfo` in `model.ts`.
3. **Name-match edges are listed in `edges`**, with `confidence: "name-match"`, in every language.
4. **Route registrations produce both edges:** the synthetic `route:<label>` node → handler
   (`calls`, `inferred`), **and** the registering function → handler (a real reference).
5. `interface` and `type` declarations are nodes (`kind: "interface" | "type"`, new in `model.ts`).
   A non-call use (function passed as a value, type reference, constant read) is an edge of the
   new kind **`references`**.
6. File-level `imports` edges are **not** asserted in fixtures. The module graph is tested inside
   each adapter's own unit tests.
7. A scenario's `affected` is **exactly** the reverse-BFS dependents of the changed symbol, up to
   depth 3, over `calls|renders|extends|implements|imports|references`. **Callees are never
   affected.** Test nodes go in `tests`, not `affected`. Go also lists the package node of every
   affected symbol.
8. A test reachable only through unprovable setup (e.g. a fixture override) **appears** in the
   scenario's `tests` with `confidence: "unknown"`. It is never dropped.
9. Go package-to-package `imports` edges are `resolved` (proved by `go list`); in degraded mode
   (no `go`) they are `inferred`.
10. `exported: false` for test and conftest symbols, even though pytest resolves fixtures by name.

Helpers:
11. `brgo` (C4) emits `kind: "selector"` for non-call references. The Go adapter maps them to
    `references`. An unresolved route handler is `null`.
12. `br_ast` (C3) adds `dynamic.reason: "dynamic-call"` for call targets that are neither dotted
    names nor subscripts (e.g. `(a or b)()`). `from . import x` has `"module": null`.

Ranking details:
14. **Package nodes in `affected`** (Go): a package is listed when at least one symbol inside it
    is affected. Its `distance` is the smallest distance of those symbols, and its `risk` the
    highest. The changed symbol's own package is listed only if another symbol in it is affected.
15. Go `testsTotal` ("N packages of M"): M = packages that contain at least one `_test.go` file.
16. A function that only *registers* routes (`registerRoutes`, `RegisterRoutes`) is **not** itself
    an entry point. It ranks by the normal rule (e.g. `med` when no entry point is within 2 hops).
17. Module-level route registration with no enclosing function (Python decorators, `urls.py`):
    only the `route:<label>` → handler edge exists; C6.4's second edge needs a registering function.
18. Answer keys may assert file-level `tests` edges (test file → subject symbol).

Unverified reason strings (shown in `Can't prove`):
13. TypeScript: `call via string key (obj[key]())`, `dynamic import(expr)`, `dynamic require(expr)`.
    Answer keys match them with `reasonContains`.

---

## C7. Pipeline interfaces (2026-11-30)

How the analysis steps connect. These signatures are authoritative; each module's owner
implements exactly this.

```ts
// src/core/risk.ts: ranking (pure, no I/O, no language literals)
export interface RankInput {
  store: GraphStore;                 // full graph for this run
  changed: ChangedSymbol[];
  reached: Reached[];                // from reverseBfs(store, changed ids)
  isTestNode(node: GraphNode): boolean;
}
export function rankAffected(input: RankInput): { affected: AffectedEntry[]; graphTests: TestCandidate[] };

// src/runners/index.ts: test selection and execution
export interface SelectInput {
  root: string;
  candidates: TestCandidate[];       // from rankAffected
  changedFiles: string[];            // for path conventions (cart.ts <-> cart.test.ts)
  languages: string[];               // adapter ids present in this run
  ctx: AdapterContext;               // ctx.runnerGateOpen gates list/collect/selectors
}
export function selectTests(input: SelectInput):
  Promise<{ tests: TestEntry[]; testsTotal: number; testsTotalSource: TestsTotalSource; warnings: string[] }>;
export function runTests(tests: TestEntry[], opts: { root: string; dryRun: boolean }): Promise<number>; // exit code

// src/core/analyze.ts: the pipeline
export type AnalyzeMode = { kind: "changed"; ref: string } | { kind: "uses"; target: string } | { kind: "map" };
export interface AnalyzeOptions {
  root: string;
  mode: AnalyzeMode;
  languages?: string[];              // --lang filter; default all registered adapters
  runnerGateOpen: boolean;           // br test or --runner-assist
  maxDepth?: number;                 // default 3
}
export function analyze(opts: AnalyzeOptions): Promise<Report>;
```

Ranking rules for `rankAffected` (the risk rule, decided 2026-11-30):
- A node is an **entry point** when `node.entry` is set or `node.kind === "route"`.
- **high**: `reached.confidence` is proven (`resolved`/`inferred`) **and** an entry point is
  within **≤ 2 proven hops** of the node, walking *dependents* (incoming edges) from the node.
  0 hops means the node is itself an entry point.
- **med**: proven, but no entry point within 2 proven hops.
- **low**: `reached.confidence` is `name-match` or `unknown`.
- Fan-in and change type order items **within** a tier only.
- `why`: from the edge to the parent: `calls X`, `renders X`, `extends X`, `implements X`,
  `imports X`, `references X`, where X is the parent node's `name`. A `name-match` edge gives
  `name match only (guess)`.
- `via` lists the labels of the nearest entry points; `viaAt` is the first one's registration
  `file`/`line`.
- Reached nodes for which `isTestNode` is true become `graphTests`, not `affected`.

---

## C8. Coverage evidence

`TestEntry.sources` also accepts `"coverage"`. A test selected only by coverage has
`confidence: "inferred"` and reason `covers <file>:<line>`, using the first covered changed
line. A test already selected by the graph keeps its confidence and gains `"coverage"` in
`sources`. The merge preserves all existing selections.

`br coverage collect [--lang ts|py|go]` explicitly runs the suite and writes
`.blastradius/coverage-map.json`. Python uses coverage.py contexts around pytest test
setup, execution and teardown. Go runs one coverage profile per test package. JavaScript
and TypeScript run the installed Vitest or Jest once per test file with V8 coverage.
Vitest requires its V8 provider to be installed locally. This per-file approach takes
longer than a single whole-suite run. Collection never installs dependencies.

`br changed` reads the map without running the collectors. A matching source hash can use
current line numbers directly. When coverage matches the exact baseline blob, a
single-line replacement maps the old covered line to the new line and a deletion uses
the old line number. Added lines and ambiguous replacements supply no historical evidence.
A stale or unreadable map produces one warning.
