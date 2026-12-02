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
		strings.Contains(diagnostics, "undefined: missing.Ping") || len(cart.Errors) != 0 {
		t.Fatalf("incorrect diagnostics: %s; cart: %v", diagnostics, cart.Errors)
	}
	requireRefs(t, main, "main.go#main", "cart/cart.go#Cart.Sum", "call", 2)
	for _, reason := range []string{"map-func-dispatch", "reflect", "plugin"} {
		if !slices.ContainsFunc(main.Dynamic, func(d dynamicSite) bool { return d.Reason == reason }) {
			t.Errorf("missing dynamic site %s: %+v", reason, main.Dynamic)
		}
	}
	if len(main.Dynamic) != 3 {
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

func TestReviewCases(t *testing.T) {
	req := serviceRequest(t)
	req.Packages[0].GoFiles = append(req.Packages[0].GoFiles, "callbacks.go", "initializers.go", "diagnostics.go", "reflection.go")
	main := analyze(req)[0]

	t.Run("callbacks", func(t *testing.T) {
		const from = "callbacks.go#RegisterRoutes"
		const handler = "callbacks.go#checkoutHandler"
		requireRefs(t, main, from, handler, "selector", 2)
		requireRefs(t, main, from, handler, "call", 1)
		requireRefs(t, main, from, "callbacks.go#callbackID", "selector", 1)
		requireRefs(t, main, from, "callbacks.go#routeName", "selector", 1)
		found := slices.ContainsFunc(main.Registrations, func(r registration) bool {
			return r.Pattern == "/callback" && r.Handler != nil && *r.Handler == handler
		})
		if !found {
			t.Errorf("missing callback registration: %+v", main.Registrations)
		}
	})

	t.Run("initializers", func(t *testing.T) {
		const file = "initializers.go#"
		requireRefs(t, main, file+"globalHandlers", file+"doA", "selector", 1)
		requireRefs(t, main, file+"left", file+"doA", "selector", 1)
		requireRefs(t, main, file+"right", file+"doB", "selector", 1)
		requireRefs(t, main, file+"left", file+"doB", "selector", 0)
		requireRefs(t, main, file+"right", file+"doA", "selector", 0)
		requireRefs(t, main, file+"tupleLeft", file+"makePair", "call", 1)
		requireRefs(t, main, file+"tupleRight", file+"makePair", "call", 1)
		requireRefs(t, main, file+"initial", file+"base", "selector", 1)
		requireRefs(t, main, file+"repeated", file+"base", "selector", 1)
	})

	t.Run("diagnostics", func(t *testing.T) {
		for _, text := range []string{"broken.go:", "undefined: cart.Missing", "undefined: missingLocal", "cannot use"} {
			if !strings.Contains(strings.Join(main.Errors, "\n"), text) {
				t.Errorf("missing diagnostic %q: %v", text, main.Errors)
			}
		}
		if len(main.Errors) != 4 {
			t.Errorf("expected four real diagnostics: %v", main.Errors)
		}
	})

	t.Run("reflect", func(t *testing.T) {
		var lines []int
		for _, site := range main.Dynamic {
			if site.File == "reflection.go" && site.Reason == "reflect" {
				lines = append(lines, site.Line)
			}
		}
		want := []int{13, 15, 16, 16, 17, 18}
		if !slices.Equal(lines, want) {
			t.Errorf("reflect dispatch lines = %v, want %v", lines, want)
		}
	})
}

func TestSourcesOverride(t *testing.T) {
	req := serviceRequest(t)
	req.Packages = req.Packages[1:] // only the in-module cart package
	const edited = "package cart\n\nfunc Overridden() int { return 1 }\n"
	req.Sources = map[string]string{"cart/cart.go": edited}
	pkg := analyze(req)[0]
	if !slices.ContainsFunc(pkg.Decls, func(d declaration) bool {
		return d.ID == "cart/cart.go#Overridden" && d.Kind == "func" && d.Signature == "func Overridden() int"
	}) {
		t.Fatalf("sources override was not parsed: %+v", pkg.Decls)
	}
	if slices.ContainsFunc(pkg.Decls, func(d declaration) bool { return d.ID == "cart/cart.go#Total" }) {
		t.Fatal("disk contents were used instead of the supplied source")
	}
}

func requireRefs(t *testing.T, pkg result, from, to, kind string, want int) {
	t.Helper()
	count := 0
	for _, ref := range pkg.Refs {
		if ref.From == from && ref.To == to && ref.Kind == kind && ref.Resolution == "types" {
			count++
		}
	}
	if count != want {
		t.Errorf("%s refs %s -> %s = %d, want %d", kind, from, to, count, want)
	}
}

func TestConcreteLocalInterfaceReceivers(t *testing.T) {
	req := serviceRequest(t)
	req.Packages = req.Packages[:1]
	req.Packages[0].GoFiles = []string{"receivers.go"}
	req.Packages[0].TestGoFiles = nil
	req.Packages[0].XTestGoFiles = nil
	req.Sources = map[string]string{"receivers.go": `
package main
type runner interface { Run() }
type engine struct{}
func (*engine) Run() {}
type other struct{}
func (other) Run() {}
func run() {
	var first runner = &engine{}
	copy := first
	copy.Run()
	runner(&engine{}).Run()
}
func unknown(input runner) {
	var changed runner = &engine{}
	changed = other{}
	changed.Run()
	input.Run()
	var taken runner = &engine{}
	_ = &taken
	taken.Run()
}
`}
	pkg := analyze(req)[0]
	requireRefs(t, pkg, "receivers.go#run", "receivers.go#engine.Run", "call", 2)
	requireRefs(t, pkg, "receivers.go#unknown", "receivers.go#engine.Run", "call", 0)
	count := 0
	for _, site := range pkg.Dynamic {
		if site.Reason == "interface-call" {
			count++
		}
	}
	if count != 3 {
		t.Errorf("got %d unresolved interface calls, want 3", count)
	}
}
