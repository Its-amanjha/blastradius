# robust-map-scale — `br map` does not finish on large repositories

**Reproduces:** the runtime of `br map` grows far faster than the file count. On real
repositories with tens of thousands of files the command has to be killed after five minutes
(see the measurements below); the synthetic chain here shows how the cost starts.

`br changed` is bounded by the same graph work and also times out on the largest repository.

## Layout

`generate.mjs` writes N TypeScript modules, each importing the previous one:

```sh
node generate.mjs 1200     # writes src/m0.ts … src/m1199.ts
```

No files are committed for this fixture; generate the size you want.

## How to reproduce

```sh
mkdir /tmp/map-scale && cp test/fixtures/robust-map-scale/generate.mjs /tmp/map-scale/
cd /tmp/map-scale
node generate.mjs 200   && /usr/bin/time -f "%e s" br map --json > /dev/null
node generate.mjs 1200  && /usr/bin/time -f "%e s" br map --json > /dev/null
node generate.mjs 3000  && /usr/bin/time -f "%e s" br map --json > /dev/null
```

(`br` is the built CLI: `node dist/cli.js`.)

## Expected

Runtime roughly proportional to the size of the graph. The README's M5 numbers are 1.7 s for a
small TypeScript project and 3.8 s for date-fns.

## Actual (measured on Windows, Node 26, cold cache per run)

| Files | `br map --json` wall time | Peak working set |
|---|---|---|
| 200 | 2.2 s / 2.4 s | 190 MiB |
| 1,200 | 24.1 s / 24.2 s | 376 MiB |
| 3,000 | 22.0 s / 24.0 s | 377 MiB |

The same command on real repositories, killed at the five-minute limit:

| Repository | Files | `br map` | Peak working set at kill |
|---|---|---|---|
| MUI monorepo | 41,678 | > 300 s (killed) | 1,036 MiB |
| Pulumi monorepo (Go + TS + Python) | 48,331 | > 300 s (killed) | 771 MiB |
| Node.js | 57,524 | > 300 s (killed) | 1,278 MiB |

`br changed` on the Node.js tree also exceeded 300 s (peak 812 MiB, no output). `br changed` on
the 41,678-file MUI tree finished in 84 s.

The synthetic modules are one line long, so the plateau at 1,200–3,000 files measures the fixed
part of the cost (project setup and serialisation), not the part that grows with real code. On
real trees with React/JSX imports and thousands of symbols the same work does not finish inside
five minutes.

## Why it matters

Both `br map` and `br changed` are presented as the tool's main entry points, and the tool's own
acceptance target is "under 3 s". On the four largest repositories in this sweep neither command
completes at a usable speed, and the run gives no progress output and no partial result — a user
cannot tell a slow run from a hung one.
