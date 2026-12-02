# Measurement harness

`measure.mjs` generates mutants from the configured repositories, runs each repository's
full suite twice as a baseline, and then runs the suite once per mutant. `summary.mjs`
prints the per-target counts. All paths come from `--root` or `BLASTRADIUS_M9_ROOT`.

```powershell
node scripts/measure/measure.mjs --root <dir> --target echo --limit 30 --seed 7 --out <dir>
node scripts/measure/summary.mjs --root <dir> --out <dir>
```

`--skip-baseline` reuses an existing flaky list for a long-running target; it is useful when a
baseline has already been measured and only the mutant sweep needs to be repeated.

The original clones are read-only inputs. Each target is copied into scratch; dependency
directories are linked read-only, and test output files are written outside the scratch
copy. Vitest's cache is redirected outside the copy too. After every mutant the changed
file is restored byte-for-byte and `git status --porcelain` must be empty.

## Operators

`relational-flip`, `arithmetic-swap`, `boolean-literal-flip`, `return-constant`,
`condition-negation`, `remove-statement`. Sites are restricted to function bodies in
non-test source files. One operator is applied per mutant.

- **TypeScript/JavaScript:** the TypeScript compiler API supplies exact AST positions,
  so edits are character-accurate. The enclosing function name becomes `symbol`.
- **Python/Go:** a masked-line scanner ignores string and comment contents and tracks
  function bodies. It is deliberately conservative: it handles one operator per line,
  simple `return`/`if` forms and call-style removable statements. It is not a full
  grammar; complex, multi-line expressions may be skipped. Go return constants are
  inferred from the function signature (`""`, `false`, `nil`, `0`).

Candidates are sorted by file and offset, then permuted with `mulberry32(seed)`. The same
seed and commit therefore produce the same ordered candidate list. A candidate that does
not compile or run is recorded as `invalid` and the loop moves to the next candidate.

## Result parsing

- Vitest: `--reporter=json --outputFile=...` → `testResults[].assertionResults`.
- pytest: `--junitxml=...` → `<testcase>` elements containing `<failure>` or `<error>`.
- Go: `go test -json` → `Action: "fail"` events with a `Test` field; package-level
  failures without a test are treated as build failures.

A test that fails in either baseline run, or whose result differs between the two
baseline runs, is flaky and excluded from `failingTests`.

## Output

One JSONL file per target in `<out>/results/<target>.jsonl`, with `id`, `target`,
`commit`, `file`, `line`, `operator`, `symbol`, `diff`, `status`, `failingTests` and
`durationMs`. Part 2 can add a `predicted` field to each record without changing the
shape of the existing fields.

## Skipped test files

`score.mjs` leaves out of the score any suggested test file whose every pytest case was skipped
in that bug's run (for example `collection skipped` when a plugin is missing). Such a file never
ran, so it can be neither a hit nor a false alarm. They are listed per bug as `unjudged` in
`<target>.scored.jsonl`.
