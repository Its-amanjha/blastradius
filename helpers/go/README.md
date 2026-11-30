# brgo

Build the helper from this directory with Go 1.21 or later. For offline Go
commands, set GOTOOLCHAIN=local, GOPROXY=off, and GOFLAGS=-mod=readonly.

The binary reads one C4 request from stdin and writes one JSON response to
stdout. The caller supplies the package and file inventory. The helper reads
those source files, checks the listed packages in dependency order, and
represents other imports as empty packages. Parse and type diagnostics are
returned with the package results. The fixture under testdata includes an
intentionally broken file and an unavailable module. Run go test ./... from
the helper directory to analyze it.

Call references use kind "call". Other selector references use kind "selector".
Route registrations use a null handler when the handler has no resolved
declaration. gRPC registrations identify the in-module implementation type.

An optional `"signatureTypes": true` asks for non-call references from exported
function parameters, results and receivers, and from struct field types. The
adapter enables it only when the change target is a type declaration, so a
body-only change does not gain unrelated edges. `brgo` still reads and parses
source text only.

## Optional `sources` field (C4 extension)

The request may carry `"sources": {"<posix relative path>": "<go source text>"}`.
When a path is present, `brgo` parses that text instead of reading the file from
disk. Nothing is written to the analysed project. The adapter uses this for
`changedSymbols`: it supplies the uncommitted text for edited files and the
previous text for deletions, then compares the reported `signature` values to
classify each change as `body`, `signature`, `added` or `deleted`. Keys use the
same posix, root-relative paths as the `file` fields in the response. Unknown
keys are ignored; files without an entry are read from disk as before.
