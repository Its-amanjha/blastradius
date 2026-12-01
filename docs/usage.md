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

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Analysis succeeded; nothing met the chosen `--fail-on` threshold. |
| `1` | Affected items exist but none are `HIGH` (returned with `--fail-on med`). |
| `2` | `HIGH` risk was found; use this in hooks and CI to block. |
| `3` | Tool or argument error: no repository for `changed`, a bad ref, an unknown or ambiguous symbol, invalid flags. |
