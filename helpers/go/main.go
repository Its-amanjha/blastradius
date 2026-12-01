package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime"
)

type request struct {
	Root       string
	ModulePath string
	// ModulePaths lists every module path in the project (a go.work workspace can
	// hold several). Type errors inside any of them are real; anything else is a
	// stub package and a resolved selector there is not reported as an error.
	ModulePaths []string
	Packages    []packageInput
	// Sources is optional. A key is a posix path relative to Root; its value is
	// the exact text to parse instead of reading that file from disk. This lets
	// the adapter analyse uncommitted edits (including deletions) without
	// writing anything to the analysed project.
	Sources map[string]string
	// SignatureTypes asks for references from exported signatures, struct fields,
	// method receivers and results. It is enabled only when a type declaration is
	// the change target, so ordinary runs do not gain unrelated edges.
	SignatureTypes bool
}

type packageInput struct {
	ImportPath   string
	Dir          string
	Name         string
	GoFiles      []string
	TestGoFiles  []string
	XTestGoFiles []string
	Imports      []string
}

type result struct {
	ImportPath    string             `json:"importPath"`
	Errors        []string           `json:"errors"`
	Decls         []declaration      `json:"decls"`
	Refs          []reference        `json:"refs"`
	Registrations []registration     `json:"registrations"`
	GRPC          []grpcRegistration `json:"grpc"`
	Dynamic       []dynamicSite      `json:"dynamic"`
	MainFunc      *string            `json:"mainFunc"`
}

type location struct {
	File string `json:"file"`
	Line int    `json:"line"`
}

type declaration struct {
	location
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	EndLine   int    `json:"endLine"`
	Exported  bool   `json:"exported"`
	Test      bool   `json:"test"`
	Signature string `json:"signature"`
}

type reference struct {
	location
	From       string `json:"from"`
	To         string `json:"to"`
	Kind       string `json:"kind"`
	Resolution string `json:"resolution"`
}

type registration struct {
	location
	Call    string  `json:"call"`
	Pattern string  `json:"pattern"`
	Handler *string `json:"handler"`
}

type grpcRegistration struct {
	location
	Register string `json:"register"`
	ImplType string `json:"implType"`
}

type dynamicSite struct {
	location
	Reason string `json:"reason"`
}

func run(in io.Reader, out io.Writer) error {
	var input request
	if err := json.NewDecoder(in).Decode(&input); err != nil {
		return fmt.Errorf("decode input: %w", err)
	}
	return json.NewEncoder(out).Encode(struct {
		Helper   string   `json:"helper"`
		Version  int      `json:"version"`
		Go       string   `json:"go"`
		Packages []result `json:"packages"`
	}{"brgo", 1, runtime.Version(), analyze(input)})
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
