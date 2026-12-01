package main

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"go/types"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
)

type source struct {
	file    *ast.File
	path    string
	aliases map[string]string
}

type unit struct {
	packageInput
	files []source
	deps  []string
	info  types.Info
	result
}

type analyzer struct {
	modulePath     string
	modulePaths    []string
	signatureTypes bool
	fset           *token.FileSet
	units          map[string]*unit
	checked        map[string]*types.Package
	ids            map[token.Pos]string
	names          map[string]map[string]string
}

func analyze(input request) []result {
	a := analyzer{
		modulePath:     input.ModulePath,
		modulePaths:    input.ModulePaths,
		signatureTypes: input.SignatureTypes,
		fset:           token.NewFileSet(), units: make(map[string]*unit),
		checked: make(map[string]*types.Package), ids: make(map[token.Pos]string),
		names: make(map[string]map[string]string),
	}
	for _, p := range input.Packages {
		a.add(input.Root, p, append(slices.Clone(p.GoFiles), p.TestGoFiles...), input.Sources)
		if len(p.XTestGoFiles) > 0 {
			a.add(input.Root, packageInput{
				ImportPath: p.ImportPath + "_test", Dir: p.Dir, Name: p.Name + "_test",
			}, p.XTestGoFiles, input.Sources)
		}
	}
	paths := make([]string, 0, len(a.units))
	for pkg := range a.units {
		paths = append(paths, pkg)
	}
	sort.Strings(paths)
	visited := make(map[string]bool)
	for _, pkg := range paths {
		a.check(pkg, visited)
	}
	results := make([]result, 0, len(paths))
	for _, pkg := range paths {
		u := a.units[pkg]
		a.scan(u)
		sort.Strings(u.Errors)
		sort.Slice(u.Decls, func(i, j int) bool { return u.Decls[i].ID < u.Decls[j].ID })
		results = append(results, u.result)
	}
	return results
}

func (a *analyzer) add(root string, p packageInput, files []string, sources map[string]string) {
	u := &unit{packageInput: p, deps: slices.Clone(p.Imports), result: result{
		ImportPath: p.ImportPath, Errors: []string{}, Decls: []declaration{}, Refs: []reference{},
		Registrations: []registration{}, GRPC: []grpcRegistration{}, Dynamic: []dynamicSite{},
	}}
	a.units[p.ImportPath] = u
	a.names[p.ImportPath] = make(map[string]string)
	ordered := slices.Clone(files)
	sort.Strings(ordered)
	for _, name := range slices.Compact(ordered) {
		filename := filepath.Join(p.Dir, name)
		rel, err := filepath.Rel(root, filename)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			u.Errors = append(u.Errors, fmt.Sprintf("%s: outside analysis root", name))
			continue
		}
		rel = filepath.ToSlash(rel)
		var text any
		if supplied, ok := sources[rel]; ok {
			text = supplied
		}
		file, err := parser.ParseFile(a.fset, filename, text, parser.AllErrors)
		if err != nil {
			u.Errors = append(u.Errors, strings.ReplaceAll(err.Error(), filename, rel))
			continue
		}
		u.files = append(u.files, source{file: file, path: rel})
		for _, spec := range file.Imports {
			importPath, _ := strconv.Unquote(spec.Path.Value)
			u.deps = append(u.deps, importPath)
		}
		a.declarations(u, file, rel)
	}
	sort.Strings(u.deps)
	u.deps = slices.Compact(u.deps)
}

func (a *analyzer) check(pkg string, visited map[string]bool) {
	u := a.units[pkg]
	if u == nil || visited[pkg] {
		return
	}
	visited[pkg] = true
	for _, dep := range u.deps {
		a.check(dep, visited)
	}
	files := make([]*ast.File, 0, len(u.files))
	for i := range u.files {
		src := &u.files[i]
		src.aliases = a.importAliases(src.file)
		files = append(files, src.file)
	}
	u.info = types.Info{
		Uses: make(map[*ast.Ident]types.Object), Types: make(map[ast.Expr]types.TypeAndValue),
		Selections: make(map[*ast.SelectorExpr]*types.Selection),
	}
	var diagnostics []error
	config := types.Config{Importer: a, FakeImportC: true, Error: func(err error) {
		diagnostics = append(diagnostics, err)
	}}
	if len(files) > 0 {
		a.checked[pkg], _ = config.Check(pkg, a.fset, files, &u.info)
	}
	a.addTypeErrors(u, diagnostics)
}

func (a *analyzer) Import(importPath string) (*types.Package, error) {
	if pkg := a.checked[importPath]; pkg != nil {
		return pkg, nil
	}
	name := path.Base(importPath)
	if u := a.units[importPath]; u != nil {
		name = u.Name
	}
	pkg := types.NewPackage(importPath, name)
	pkg.MarkComplete()
	return pkg, nil
}

func (a *analyzer) declarations(u *unit, file *ast.File, rel string) {
	add := func(ident *ast.Ident, symbol, kind string, node ast.Node, signature string) {
		if ident.Name == "_" {
			return
		}
		pos := a.fset.PositionFor(node.Pos(), false)
		id := rel + "#" + symbol
		u.Decls = append(u.Decls, declaration{
			location: location{rel, pos.Line}, ID: id, Name: ident.Name, Kind: kind,
			EndLine: a.fset.PositionFor(node.End(), false).Line, Exported: ast.IsExported(ident.Name),
			Test: strings.HasSuffix(rel, "_test.go"), Signature: signature,
		})
		a.ids[ident.Pos()] = id
		if kind != "method" && ast.IsExported(ident.Name) {
			a.names[u.packageInput.ImportPath][ident.Name] = id
		}
	}
	for _, node := range file.Decls {
		switch decl := node.(type) {
		case *ast.FuncDecl:
			symbol, kind := decl.Name.Name, "func"
			if decl.Recv != nil {
				kind = "method"
				if len(decl.Recv.List) > 0 {
					symbol = receiverName(decl.Recv.List[0].Type) + "." + symbol
				}
			}
			header := *decl
			header.Body = nil
			add(decl.Name, symbol, kind, decl, a.format(&header))
			if file.Name.Name == "main" && kind == "func" && symbol == "main" && !strings.HasSuffix(rel, "_test.go") {
				id := a.ids[decl.Name.Pos()]
				u.MainFunc = &id
			}
		case *ast.GenDecl:
			for _, node := range decl.Specs {
				switch spec := node.(type) {
				case *ast.TypeSpec:
					add(spec.Name, spec.Name.Name, "type", spec, "type "+a.format(spec))
				case *ast.ValueSpec:
					kind := decl.Tok.String()
					for _, name := range spec.Names {
						add(name, name.Name, kind, spec, kind+" "+a.format(spec))
					}
				}
			}
		}
	}
}

func (a *analyzer) format(node ast.Node) string {
	var buf bytes.Buffer
	_ = format.Node(&buf, a.fset, node)
	return buf.String()
}

func receiverName(expr ast.Expr) string {
	switch expr := expr.(type) {
	case *ast.Ident:
		return expr.Name
	case *ast.StarExpr:
		return receiverName(expr.X)
	case *ast.IndexExpr:
		return receiverName(expr.X)
	case *ast.IndexListExpr:
		return receiverName(expr.X)
	case *ast.ParenExpr:
		return receiverName(expr.X)
	}
	return ""
}

func (a *analyzer) importAliases(file *ast.File) map[string]string {
	aliases := make(map[string]string)
	for _, spec := range file.Imports {
		pkg, _ := strconv.Unquote(spec.Path.Value)
		name := path.Base(pkg)
		if target := a.units[pkg]; target != nil {
			name = target.Name
		}
		if spec.Name != nil {
			name = spec.Name.Name
		}
		if name != "_" && name != "." {
			aliases[name] = pkg
		}
	}
	return aliases
}
