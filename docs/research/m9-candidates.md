# M9 candidate repositories

Status: research complete. One repository per language was selected and its unit suite passed twice in a row on this machine.

- Date: 2026-11-30
- Machine: Windows 11, Python 3.13.14, Node 26.13.1, npm 11.20.0, Go 1.27.4
- Scratch directory: `<scratch>` (outside the repository)

## Selection summary

| Language | Chosen repository | Commit | License | Source files | Tests | Run 1 wall | Run 2 wall | Failed / flaked |
|---|---|---|---|---|---|---|---|---|
| TypeScript | `date-fns/date-fns` | `a9739fb3e5384a810e90d7376446f6d84ecc5029` | MIT | 1,755 `.ts` / `.tsx` | 3,167 (3,148 pass, 19 skip) | 9.82 s | 8.52 s | 0 / 0 |
| Python | `pallets/werkzeug` | `0f43c6ebd426039e4b99ec22535c2c8a2ec2f69f` | BSD-3-Clause | 142 `.py` (54 src, 34 tests) | 1,016 collected (1,015 pass, 1 skip) | 58.90 s | 38.06 s | 0 / 0 |
| Go | `labstack/echo` | `59aacddc4a13904b8a80a76f1ec838c495b5feca` | MIT | 115 `.go` (47 non-test, 68 test files) | 775 top-level (771 `Test*` + 4 `Example*`), 3,696 including subtests | 4.79 s | 5.44 s | 0 / 0 |

The two runs in the table are the accepted consecutive runs. The test output tails are pasted in each section.

## TypeScript — `date-fns/date-fns`

### Identity

- URL: <https://github.com/date-fns/date-fns>
- Commit: `a9739fb3e5384a810e90d7376446f6d84ecc5029`
- License: MIT (`pkgs/core/LICENSE.md`)
- Package version: 4.4.0 (`pkgs/core/package.json`)
- Source files: 1,755 tracked `.ts` / `.tsx` files. The `main` vitest project runs 253 `test.ts` files under `pkgs/core/src`; the repository contains 260 `test.ts` files in total.
- Test count: 3,167 tests in the `main` project (3,148 passed, 19 skipped).

### Install

```powershell
cd <scratch>\date-fns
npx --yes pnpm@10.12.4 install --frozen-lockfile
```

Result: 751 packages installed in 57.4 s. pnpm reported ignored build scripts for `@parcel/watcher`, `@swc/core`, `esbuild` and `protobufjs`; the tests do not need those scripts.

### Test command

```powershell
cd <scratch>\date-fns\pkgs\core
$env:HTTP_PROXY='http://127.0.0.1:9'
$env:HTTPS_PROXY='http://127.0.0.1:9'
$env:ALL_PROXY='http://127.0.0.1:9'
$env:NO_PROXY=''
.\node_modules\.bin\vitest.CMD run --project main
```

`--project main` is required for an offline unit run. `pkgs/core/vitest.config.ts` defines three projects:

- `main` — Node unit tests, `dir: "src"`, `include: ["**/test.ts"]`.
- `browser` — same files in Chromium through Playwright; needs a Playwright browser that is not installed here.
- `temporarily` — `test.tp.ts` files; 69 files in the repository, not part of the main unit suite.

### Run 1 (real tail)

```text
 RUN  v5.0.1 <scratch>/date-fns/pkgs/core


 Test Files  253 passed (253)
      Tests  3148 passed | 19 skipped (3167)
   Start at  01:33:01
   Duration  7.09s (transform 58%, import 32%, tests 9%, worker 1%)

WALL_SECONDS=9.8235396
```

### Run 2 (real tail)

```text
 RUN  v5.0.1 <scratch>/date-fns/pkgs/core


 Test Files  253 passed (253)
      Tests  3148 passed | 19 skipped (3167)
   Start at  01:33:14
   Duration  6.44s (transform 56%, import 34%, tests 9%, worker 1%, environment 1%)

WALL_SECONDS=8.5193595
```

### Failures and flakes

0 failures and 0 flakes across the two accepted runs. Both runs skipped the same 19 tests.

### Why it fits the criteria

1. **Permissive license:** MIT.
2. **100–2,000 source files, at least 100 tests:** 1,755 `.ts` / `.tsx` files; 3,167 tests.
3. **Offline unit suite:** the two runs above used dead HTTP/HTTPS/ALL proxy variables (`http://127.0.0.1:9`) with an empty `NO_PROXY`. No database, Docker, API key or external service is used by the `main` project.
4. **Runs on Windows with the tools present:** Node 26.13.1, pnpm 10.12.4, vitest 5.0.1.
5. **Under 5 minutes:** 8.52–9.82 s wall.
6. **Python-specific criterion:** not applicable.
7. **TypeScript runner and barrels:** vitest; `pkgs/core/src/index.ts` and the per-function `index.ts` barrels are present.
8. **Go-specific criterion:** not applicable.

### Risks

- `--project main` deliberately excludes the `browser` project (needs Playwright Chromium) and the `temporarily` project (`test.tp.ts`). The M9 harness must use the same project selection or it will not be a unit-only run.
- The repository is a pnpm monorepo; installation needs the pnpm cache or network once. The test run itself is offline.
- 19 tests are skipped. They are the same 19 in both runs, but the harness should decide whether skips count as green.
- date-fns names test files `test.ts`, not `*.test.ts`; the harness must use the vitest project configuration rather than a generic glob.

### Backups (2)

1. **`react-hook-form/react-hook-form`**
   - URL: <https://github.com/react-hook-form/react-hook-form>
   - Commit: `170a9e75bd4deb44d4c90ba7e196628ba95148d1`
   - License: MIT
   - Size and tests: 423 `.ts` / `.tsx` files; 169 Jest test files; 1,738 `it()` / `test()` calls.
   - Runner: `jest --config ./scripts/jest/jest.config.js`.
   - Why it is a backup: smaller and focused on a single library, with a mature Jest suite.
   - Risk: React DOM/jsdom environment; the suite was not timed in this pass.

2. **`colinhacks/zod`**
   - URL: <https://github.com/colinhacks/zod>
   - Commit: `d40c329910436e528d3c26cb1b9179e05abebf05`
   - License: MIT
   - Size and tests: 513 `.ts` / `.tsx` files; 203 test files; 2,805 `it()` / `test()` calls.
   - Runner: vitest (`nub exec --node vitest run` in `packages/zod`).
   - Why it is a backup: vitest, many tests, pure TypeScript validation logic.
   - Risk: the workspace uses the `nub` package manager; installation and command resolution need care. Not timed in this pass.

## Python — `pallets/werkzeug`

### Identity

- URL: <https://github.com/pallets/werkzeug>
- Commit: `0f43c6ebd426039e4b99ec22535c2c8a2ec2f69f`
- License: BSD-3-Clause (`LICENSE.txt`)
- Package version: 3.2.0.dev0
- Source files: 142 `.py` files (54 under `src/`, 34 under `tests/`).
- Test count: 1,016 collected; 1,015 passed and 1 skipped in both runs.

### Install

```powershell
cd <scratch>\werkzeug
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[tests]"
```

The venv contained pytest 9.2.0, cffi 2.1.1, cryptography 50.0.2, ephemeral-port-reserve 1.1.4, pytest-timeout 2.4.0 and watchdog 7.1.1, i.e. the project's `tests` extra.

### Test command

```powershell
cd <scratch>\werkzeug
$env:HTTP_PROXY='http://127.0.0.1:9'
$env:HTTPS_PROXY='http://127.0.0.1:9'
$env:ALL_PROXY='http://127.0.0.1:9'
$env:NO_PROXY=''
.\.venv\Scripts\python.exe -m pytest -q
```

### Run 1 (real tail)

```text
........................................................s............... [ 77%]
........................................................................ [ 85%]
........................................................................ [ 92%]
........................................................................ [ 99%]
........                                                                 [100%]
1015 passed, 1 skipped in 56.71s
```

Wall time including interpreter startup: 58.90 s.

### Run 2 (real tail)

```text
........................................................s............... [ 77%]
........................................................................ [ 85%]
........................................................................ [ 92%]
........................................................................ [ 99%]
........                                                                 [100%]
1015 passed, 1 skipped in 36.39s
```

Wall time including interpreter startup: 38.06 s.

### Failures and flakes

0 failures and 0 flakes across the two accepted runs. Both runs skipped the same single test.

### Why it fits the criteria

1. **Permissive license:** BSD-3-Clause.
2. **100–2,000 source files, at least 100 tests:** 142 `.py` files; 1,016 collected tests.
3. **Offline unit suite:** both runs used dead HTTP/HTTPS/ALL proxy variables with an empty `NO_PROXY`. The suite uses local sockets and local SSL servers, not external services, a database, Docker or API keys.
4. **Runs on Windows with the tools present:** Python 3.13.14; the wheel dependencies installed successfully.
5. **Under 5 minutes:** 38.06–58.90 s wall.
6. **pytest with conftest fixtures:** pytest 9.2.0 and `tests/conftest.py` are used; the suite relies on fixtures such as the local development-server and client fixtures defined there.
7. **TypeScript-specific criterion:** not applicable.
8. **Go-specific criterion:** not applicable.

### Risks

- The suite starts local sockets and TLS servers. A firewall or a proxy that intercepts loopback traffic can break it; the accepted runs used an empty `NO_PROXY` and dead proxies, and passed.
- One test is skipped. It is the same skip in both runs.
- The checkout is the development version (`3.2.0.dev0`), not a released tag.
- `cryptography` and `cffi` need Python 3.13-compatible wheels at install time; the test run itself is offline.

### Backups (2)

1. **`aio-libs/aiohttp`**
   - URL: <https://github.com/aio-libs/aiohttp>
   - Commit: `f6bd242e7d3cf8ab3097fb5be1c5b44464bb80c3`
   - License: Apache-2.0
   - Size and tests: 173 `.py` files; 79 `test_*.py` modules; `tests/conftest.py` present.
   - Runner: pytest with conftest fixtures.
   - Why it is a backup: a large async HTTP library with a mature pytest suite and many conftest fixtures.
   - Risk: the async suite is larger and may be slower; not timed in this pass.

2. **`psf/black`**
   - URL: <https://github.com/psf/black>
   - Commit: `573c81eb4628d376165c6c4f6e2893801c150d0f`
   - License: MIT
   - Size and tests: 455 `.py` files; 15 `test_*.py` modules (397 files under `tests/`, including fixtures); `tests/conftest.py` present.
   - Runner: pytest with conftest fixtures.
   - Why it is a backup: pytest + conftest, many end-to-end formatter assertions.
   - Risk: the formatter tests may exceed 5 minutes on this machine; not timed in this pass.

### Python candidates rejected

- `pydantic/pydantic`: more than 3,000 `.py` files, over the 2,000-file cap.
- `pallets/flask`: 83 `.py` files, below the 100-file floor.
- `pallets/jinja`: 60 `.py` files, below the 100-file floor.

## Go — `labstack/echo`

### Identity

- URL: <https://github.com/labstack/echo>
- Commit: `59aacddc4a13904b8a80a76f1ec838c495b5feca`
- License: MIT
- Module: `github.com/labstack/echo/v5` (the test log reports Echo v5.4.7)
- Source files: 115 `.go` files (68 `_test.go`, 47 non-test).
- Packages: 3 — `github.com/labstack/echo/v5`, `.../echotest`, `.../middleware`.
- Test count: 775 top-level test/example functions (771 `Test*` + 4 `Example*`); 3,696 passing events including subtests.

### Install

```powershell
cd <scratch>\echo
$env:GOTOOLCHAIN='local'
$env:GOFLAGS='-mod=readonly'
Remove-Item Env:GOPROXY -ErrorAction SilentlyContinue
& 'C:\Program Files\Go\bin\go.exe' mod download
```

Result: exit code 0. This is a one-time module download into the local Go module cache. See "Deviations" below: this install-time call is the only Go call that did not set `GOPROXY=off`.

### Test command

```powershell
cd <scratch>\echo
$env:GOTOOLCHAIN='local'
$env:GOPROXY='off'
$env:GOFLAGS='-mod=readonly'
& 'C:\Program Files\Go\bin\go.exe' test -count=1 ./...
```

`-count=1` disables the Go test cache, so each accepted run really executed the suite.

### Run 1 (real tail)

```text
ok  	github.com/labstack/echo/v5	1.761s
ok  	github.com/labstack/echo/v5/echotest	2.564s
ok  	github.com/labstack/echo/v5/middleware	2.336s
WALL_SECONDS=4.7910898
```

### Run 2 (real tail)

```text
ok  	github.com/labstack/echo/v5	1.345s
ok  	github.com/labstack/echo/v5/echotest	2.380s
ok  	github.com/labstack/echo/v5/middleware	2.050s
WALL_SECONDS=5.4378898
```

### Failures and flakes

0 failures and 0 flakes across the two accepted runs. An earlier attempt with a dead HTTP proxy failed because the tests make loopback HTTP requests through the Go HTTP client; that was an environment artifact, not a test failure. The accepted runs used no proxy variables and `GOPROXY=off`.

### Why it fits the criteria

1. **Permissive license:** MIT.
2. **100–2,000 source files, at least 100 tests:** 115 `.go` files; 775 top-level tests.
3. **Offline unit suite:** the test command sets `GOPROXY=off` and `GOFLAGS=-mod=readonly`; the tests bind loopback HTTP servers and do not call external services, a database, Docker or API keys.
4. **Runs on Windows with the tools present:** Go 1.27.4.
5. **Under 5 minutes:** 4.79–5.44 s wall.
6. **Python-specific criterion:** not applicable.
7. **TypeScript-specific criterion:** not applicable.
8. **Go packages and HTTP handler:** three packages (`echo`, `middleware`, `echotest`); the root package is an HTTP framework with handlers, middleware and a test helper package that import each other.

### Risks

- **Main risk:** the repository has external module requirements (`testify`, `golang.org/x/net`, `golang.org/x/time`, and indirect modules). A clean machine with an empty module cache and `GOPROXY=off` cannot build it. This run relies on a one-time `go mod download` with network access.
- The package graph is shallow: three packages in a star around the root, not a deep internal-package graph. It satisfies "several packages" but is not the strongest possible example.
- The tests bind ephemeral loopback ports. A firewall or proxy that intercepts loopback traffic can break them.
- The checkout is on the v5 line (test log: v5.4.7), not a v4 release.
- `-count=1` is required for honest timing; without it Go may report cached results.

### Backups (2)

1. **`valyala/fasthttp`**
   - URL: <https://github.com/valyala/fasthttp>
   - Commit: `62fa035a99360cab8a27a182e82ca0433c22dc20`
   - License: MIT
   - Size and tests: 197 `.go` files; 109 test files; 1,269 `Test*` functions plus 17 examples.
   - Verified: `go test -count=1 ./...` with `GOPROXY=off` passed twice (41.85 s and 20.55 s wall).
   - Why it is a backup: an HTTP server/client library with many handlers and low-level packages; a deeper package graph than Echo.
   - Risk: lower-level API and external dependencies; still a smaller non-test source count than a full application.

2. **`mgechev/revive`**
   - URL: <https://github.com/mgechev/revive>
   - Commit: `e9925b6e58f04449ea3fb12c21d4a54c591ca056`
   - License: MIT
   - Size and tests: 777 `.go` files; 299 `Test*` functions; several `internal/` packages.
   - Verified: `go test -count=1 ./...` with `GOPROXY=off` passed once (106.93 s wall).
   - Why it is a backup: deep internal package graph and a large test suite.
   - Risk: no HTTP handler; the 107 s suite is still under 5 minutes but slower than Echo.

### Go candidates rejected

| Repository | Commit / evidence | Why rejected |
|---|---|---|
| `klauspost/compress` | `364f122bf8d59de3e95d2802296b681aedf2c7bf`; 260 `.go`, 654 `Test*`, zero external requirements | `zstd` hit the 600 s test timeout; full wall 654 s, over the 5-minute limit |
| `gin-gonic/gin` | `eb4d4b52e5a0cf794e915ac2a62f0b0e3c631fa8`; 99 `.go`, 646 `Test*` | 99 source files, one below the 100-file floor |
| `yuin/goldmark` | `48a280dc98e32bb86cdd0368a8df7cc6ea4d13f6`; 85 `.go` | Below the 100-file floor |
| `gofiber/fiber` | `0d4d872a29e844159a59b0b9f4cd7afab6ec624a`; 425 `.go`, 3,298 `Test*` | First offline run failed two `SendFile` tests with `i/o timeout` after 153.86 s; not a clean baseline |
| `golang/sys` | `d4690d67735d787b2bd65bdce698530bd833cda6`; 489 `.go`, 302 `Test*`, zero deps | Two Windows tests fail with `Access is denied` (`TestListWireGuardDrivers`, `TestLog`) |
| `golang/text` | `9e7a977af666c905df3ed873e586656a44b3441f`; 432 `.go`, 319 `Test*` | `GOPROXY=off` fails on `cmd/gotext` and `message/pipeline` because `golang.org/x/tools` is not in the cache |
| `traefik/yaegi` | 600 s timeout | Full wall 636.67 s, over the 5-minute limit |
| `tetratelabs/wazero` | 10,926 files | Over the 2,000-file cap |
| `go-kit/kit` | `78fbbceece7bbcf073bee814a7772f4397ea756c` | `GOPROXY=off` failed with `module lookup disabled` |
| `golang/image` | `884d13f747188b6b8581f58ddb403e7a98874f3c` | External module requirements; not fully vetted offline |
| `gonum/gonum` | 1,898 `.go` files | Large numerical suite; not timed, likely over 5 minutes |
| `protobuf-go` | `c27cad1bc282b1f7e0213d8d070156030d8ce312`; 487 `.go`, 261 `Test*` | Viable but no HTTP handler; not timed |
| `mvdan/sh` | `9780540a62e186b4bf02b61752daebbe797afb63`; 96 `.go` | Below the 100-file floor |
| `rs/zerolog` | `284f7c889533b78603191349f4a5c48628d7afd2`; 83 `.go` | Below the 100-file floor |
| `dop251/goja` | `516d13cfa287a45b1a2e92093f2471ffe9a2850d`; 129 `.go`, 1,135 `Test*` | Viable but external dependencies; not timed |
| `golang/crypto` | `4dc4fb521066771bf29f551e6bc3912493c58b7c`; 279 `.go`, 646 `Test*` | Viable but external dependencies; not timed |

## Review notes (2026-11-30)

- **Independent rerun** on the same machine, at the stated commits with unmodified clones:
  date-fns 3,148 passed / 19 skipped (7 s); werkzeug 1,015 passed / 1 skipped (46 s); echo, all
  packages `ok`.
- **Werkzeug is weak on the conftest criterion.** Its `tests/` defines only 3 fixtures (2 in
  `conftest.py`), used by few tests. It measures ordinary import-graph recall well but barely
  exercises the conftest failure mode that M9 exists to measure. Before M9, time the
  fixture-heavy backup listed above twice; switch if it passes offline in under 5 minutes.
- **Harness note:** echo's tests start local HTTP servers. The dead `HTTP_PROXY`/`HTTPS_PROXY`/
  `ALL_PROXY` variables used for the date-fns offline run make three echo tests fail. For Go,
  `GOPROXY=off` alone keeps runs offline.
- **Harness note:** the Go install needed one `go mod download` with network access. The harness
  must prepare dependency caches once, outside the measured runs.
