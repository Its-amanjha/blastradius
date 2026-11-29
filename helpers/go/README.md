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
