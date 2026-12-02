# Using blastradius in hooks and CI

These snippets assume `br` is on `PATH`. To install it from a checkout:

```sh
npm ci
npm run build
npm link -g
```

Set `BLASTRADIUS_HOME` to the checkout if you prefer calling the built entry point directly:

```sh
node "$BLASTRADIUS_HOME/dist/cli.js" changed --fail-on high
```

## Pre-commit hook

Put this in `.git/hooks/pre-commit` and make it executable (`chmod +x .git/hooks/pre-commit`):

```sh
#!/bin/sh
br changed --fail-on high
```

A `HIGH` item exits `2`, so Git stops the commit. Exit `0` and `1` let it through.

### Hook-manager style

Put this in `.husky/pre-commit` (a hook manager creates `.husky/_/husky.sh` for you):

```sh
#!/usr/bin/env sh
. "$(dirname -- "$0")/_/husky.sh"

br changed --fail-on high
```

## GitHub Actions

Install the CLI, run the check, and keep the JSON report as an artifact:

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 20
- run: npm ci && npm run build && npm link -g
- name: Blast radius
  run: br changed --since origin/main --fail-on high --json --out br.json
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: blast-radius
    path: br.json
```

The `run` step exits `2` on `HIGH` risk, which fails the job. `if: always()` still uploads the
report so you can inspect what was reported.

## Reading the JSON with `jq`

Top-risk items:

```sh
jq -r '.affected[] | select(.risk == "high") | "\(.risk) \(.symbol) \(.file):\(.line) \(.why)"' br.json
```

Copy-ready test commands:

```sh
jq -r '.tests[].command' br.json
```

Without `jq`, the same two reads are:

```sh
node -e "const r=require('./br.json'); for(const a of r.affected.filter(a=>a.risk==='high')) console.log([a.risk,a.symbol,a.file+':'+a.line,a.why].join(' '))"
node -e "for(const t of require('./br.json').tests) console.log(t.command)"
```

## Coverage fusion

Some links cannot be followed statically: pytest fixtures, interface calls, reflection and string
registries. Once, after the static analysis is not enough, run:

```sh
br coverage collect            # optional: --lang ts|py|go
```

It runs the suite once and writes `.blastradius/coverage-map.json`. It installs nothing: Python
needs coverage.py and pytest, Go needs Go, and TypeScript/JavaScript needs Vitest (with its V8
provider) or Jest already installed. It costs one full test run — about 8.5 minutes on aiohttp.

`br changed` only reads the map; it never runs a collector. It adds tests that executed a changed
line, with reason `covers <file>:<line>` and a `coverage` label. It never removes a test found by
the graph. A map recorded for different file contents is ignored with one warning line.

Until a map exists, a text `br changed` run that found a change ends with a one-line `Tip:` on
stderr pointing at `br coverage collect`, and `br doctor` shows whether coverage was collected.
Set `BLASTRADIUS_NO_TIPS=1` to silence the tip.

## Troubleshooting

Every failure is one line on stderr with exit code `3`; the message names the thing that is wrong
and the fix.

| Message | What to do |
|---|---|
| `No Git repository found in the current directory.` | `changed`, `test` and `report` need a work tree. `map`, `uses`, `doctor` and `coverage collect` work without one. |
| `--since X: no such ref. Run git fetch --tags, or pass a commit.` | Fetch the ref or pass a commit that exists. |
| `--since HEAD~5: history is shallow. Run git fetch --unshallow, or pass an available commit.` | A shallow clone has no older commits. |
| `cache: .blastradius cannot be written; continuing without a cache.` | Make `.blastradius` writable, or accept slower runs. The analysis still completes. |
| `cache: .blastradius/cache.json could not be read; ignoring it and rebuilding.` | The cache is rebuilt on the next run. |
| `coverage: .blastradius/coverage-map.json could not be read; ignoring it. Run br coverage collect to rebuild it.` | Run `br coverage collect`. |
| `Nothing to analyse: no supported files or changes.` | No supported source files were found; exit code is `0`. |

Ctrl+C stops the run promptly and leaves no half-written cache file.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Analysis succeeded; nothing met the chosen `--fail-on` threshold. |
| `1` | Affected items exist but none are `HIGH` (returned with `--fail-on med`). |
| `2` | `HIGH` risk was found; use this in hooks and CI to block. |
| `3` | Tool or argument error: no repository for `changed`, a bad ref, an unknown or ambiguous symbol, invalid flags. |
