package main

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func serviceRequest(t *testing.T) request {
	t.Helper()
	root, err := filepath.Abs("testdata/service")
	if err != nil {
		t.Fatal(err)
	}
	const module = "example.test/service"
	return request{Root: root, ModulePath: module, Packages: []packageInput{
		{ImportPath: module, Dir: root, Name: "main", GoFiles: []string{"main.go", "broken.go"},
			TestGoFiles: []string{"main_test.go"}, XTestGoFiles: []string{"external_test.go"},
			Imports: []string{module + "/cart", "example.invalid/uncached-brgo/client", "net/http", "reflect", "plugin"}},
		{ImportPath: module + "/cart", Dir: filepath.Join(root, "cart"), Name: "cart", GoFiles: []string{"cart.go"}},
	}}
}

func TestService(t *testing.T) {
	req := serviceRequest(t)
	encode := func() []byte {
		t.Helper()
		input, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		var output bytes.Buffer
		if err := run(bytes.NewReader(input), &output); err != nil {
			t.Fatal(err)
		}
		return output.Bytes()
	}
	output := encode()
	slices.Reverse(req.Packages)
	if !bytes.Equal(output, encode()) {
		t.Fatal("output changed when packages were reordered")
	}
	var envelope struct {
		Helper   string
		Version  int
		Packages []result
	}
	if err := json.Unmarshal(output, &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Helper != "brgo" || envelope.Version != 1 || len(envelope.Packages) != 3 {
		t.Fatalf("unexpected envelope: %+v", envelope)
	}
	main, cart, xtest := envelope.Packages[0], envelope.Packages[1], envelope.Packages[2]
	if main.MainFunc == nil || *main.MainFunc != "main.go#main" || xtest.MainFunc != nil {
		t.Fatalf("incorrect main function: %v", main.MainFunc)
	}
	for _, to := range []string{"cart/cart.go#Total", "cart/cart.go#Echo", "cart/cart.go#Cart.Sum"} {
		requireCall(t, main, "main.go#main", to)
	}
	requireCall(t, main, "main_test.go#TestInternal", "main.go#handler")
	requireCall(t, xtest, "external_test.go#TestExternal", "cart/cart.go#Total")
	if xtest.ImportPath != req.ModulePath+"_test" || len(xtest.Decls) != 1 || !xtest.Decls[0].Test {
		t.Fatalf("incorrect external test package: %+v", xtest)
	}
	if !slices.ContainsFunc(main.Decls, func(d declaration) bool {
		return d.ID == "main_test.go#TestInternal" && d.Test
	}) || slices.ContainsFunc(main.Decls, func(d declaration) bool { return d.File == "broken.go" }) {
		t.Fatalf("incorrect declarations: %+v", main.Decls)
	}
	diagnostics := strings.Join(main.Errors, "\n")
	if strings.Contains(diagnostics, req.Root) || !strings.Contains(diagnostics, "broken.go:") ||
		!strings.Contains(diagnostics, "undefined: missing.Ping") || len(cart.Errors) != 0 {
		t.Fatalf("incorrect diagnostics: %s; cart: %v", diagnostics, cart.Errors)
	}
	for _, reason := range []string{"interface-call", "map-func-dispatch", "reflect", "plugin"} {
		if !slices.ContainsFunc(main.Dynamic, func(d dynamicSite) bool { return d.Reason == reason }) {
			t.Errorf("missing dynamic site %s: %+v", reason, main.Dynamic)
		}
	}
	if len(main.Dynamic) != 4 {
		t.Errorf("unexpected dynamic sites: %+v", main.Dynamic)
	}
	if len(main.Registrations) != 1 || main.Registrations[0].Pattern != "POST /x" ||
		main.Registrations[0].Handler == nil || *main.Registrations[0].Handler != "main.go#handler" {
		t.Errorf("incorrect route registrations: %+v", main.Registrations)
	}
	if len(main.GRPC) != 1 || main.GRPC[0].Register != "RegisterCartServer" ||
		main.GRPC[0].ImplType != "main.go#cartServer" {
		t.Errorf("incorrect gRPC registrations: %+v", main.GRPC)
	}
}

func requireCall(t *testing.T, pkg result, from, to string) {
	t.Helper()
	if !slices.ContainsFunc(pkg.Refs, func(ref reference) bool {
		return ref.From == from && ref.To == to && ref.Kind == "call" && ref.Resolution == "types"
	}) {
		t.Errorf("missing types call %s -> %s: %+v", from, to, pkg.Refs)
	}
}
