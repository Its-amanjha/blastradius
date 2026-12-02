package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

func (a *analyzer) scan(u *unit) {
	for _, src := range u.files {
		for _, node := range src.file.Decls {
			switch decl := node.(type) {
			case *ast.FuncDecl:
				from := a.ids[decl.Name.Pos()]
				if decl.Body != nil {
					a.scanNode(u, src, from, decl.Body)
				}
				// A non-call use of a type in a signature is a real reference, but only
				// requested when the change target is a type declaration: ordinary runs
				// must not gain unrelated edges.
				if a.signatureTypes && decl.Name.IsExported() && decl.Type.Params != nil && !strings.HasSuffix(src.path, "_test.go") {
					a.scanNode(u, src, from, decl.Type.Params)
					if decl.Type.Results != nil {
						a.scanNode(u, src, from, decl.Type.Results)
					}
					if decl.Recv != nil {
						a.scanNode(u, src, from, decl.Recv)
					}
				}
			case *ast.GenDecl:
				if a.signatureTypes && decl.Tok == token.TYPE {
					for _, spec := range decl.Specs {
						typeSpec, ok := spec.(*ast.TypeSpec)
						if !ok {
							continue
						}
						structType, ok := typeSpec.Type.(*ast.StructType)
						if !ok {
							continue
						}
						from := a.ids[typeSpec.Name.Pos()]
						for _, field := range structType.Fields.List {
							a.scanNode(u, src, from, field.Type)
						}
					}
				}
				a.scanInitializers(u, src, decl)
			}
		}
	}
	byLocation := func(a, b location) bool {
		if a.File != b.File {
			return a.File < b.File
		}
		return a.Line < b.Line
	}
	sort.SliceStable(u.Refs, func(i, j int) bool { return byLocation(u.Refs[i].location, u.Refs[j].location) })
	sort.SliceStable(u.Dynamic, func(i, j int) bool { return byLocation(u.Dynamic[i].location, u.Dynamic[j].location) })
	sort.SliceStable(u.Registrations, func(i, j int) bool { return byLocation(u.Registrations[i].location, u.Registrations[j].location) })
	sort.SliceStable(u.GRPC, func(i, j int) bool { return byLocation(u.GRPC[i].location, u.GRPC[j].location) })
}

func (a *analyzer) scanInitializers(u *unit, src source, decl *ast.GenDecl) {
	if decl.Tok != token.VAR && decl.Tok != token.CONST {
		return
	}
	var values []ast.Expr
	for _, node := range decl.Specs {
		spec := node.(*ast.ValueSpec)
		if len(spec.Values) > 0 || decl.Tok == token.VAR {
			values = spec.Values
		}
		for i, name := range spec.Names {
			from := a.ids[name.Pos()]
			switch {
			case len(values) == 1:
				// A single multi-result initializer contributes to every declared name.
				a.scanNode(u, src, from, values[0])
			case i < len(values):
				a.scanNode(u, src, from, values[i])
			}
		}
	}
}

func (a *analyzer) scanNode(u *unit, src source, from string, root ast.Node) {
	callees := make(map[ast.Expr]bool)
	selectorNames := make(map[*ast.Ident]bool)
	var writes map[*ast.Object]bool
	ast.Inspect(root, func(node ast.Node) bool {
		if node == nil {
			return true
		}
		loc := location{src.path, a.fset.PositionFor(node.Pos(), false).Line}
		switch expr := node.(type) {
		case *ast.CallExpr:
			callee := callable(expr.Fun, &u.info)
			callees[callee] = true
			a.addRef(u, src, loc, from, callee, "call")
			resolvedReceiver := false
			if selector, ok := callee.(*ast.SelectorExpr); ok {
				if sel := u.info.Selections[selector]; sel != nil && types.IsInterface(sel.Recv()) {
					if writes == nil {
						writes = localWrites(root)
					}
					if to := a.concreteMethod(u, selector, writes); from != "" && to != "" {
						u.Refs = append(u.Refs, reference{loc, from, to, "call", "types"})
						resolvedReceiver = true
					}
				}
			}
			a.scanCall(u, src, loc, expr, callee, resolvedReceiver)
		case *ast.SelectorExpr:
			selectorNames[expr.Sel] = true
			if !callees[expr] {
				a.addRef(u, src, loc, from, expr, "selector")
			}
		case *ast.Ident:
			if !callees[expr] && !selectorNames[expr] {
				a.addRef(u, src, loc, from, expr, "selector")
			}
		}
		return true
	})
}

func callable(expr ast.Expr, info *types.Info) ast.Expr {
	expr = unparen(expr)
	switch index := expr.(type) {
	case *ast.IndexListExpr:
		return unparen(index.X)
	case *ast.IndexExpr:
		if info.Types[index].IsValue() {
			if _, ok := object(info, unparen(index.X)).(*types.Func); ok {
				return unparen(index.X)
			}
		}
	}
	return expr
}

func object(info *types.Info, expr ast.Expr) types.Object {
	switch expr := expr.(type) {
	case *ast.Ident:
		return info.Uses[expr]
	case *ast.SelectorExpr:
		return info.Uses[expr.Sel]
	}
	return nil
}

func importedPath(u *unit, src source, sel *ast.SelectorExpr) string {
	id, ok := sel.X.(*ast.Ident)
	if !ok {
		return ""
	}
	if obj := u.info.Uses[id]; obj != nil {
		if imported, ok := obj.(*types.PkgName); ok {
			return imported.Imported().Path()
		}
		return ""
	}
	if id.Obj == nil {
		return src.aliases[id.Name]
	}
	return ""
}

func (a *analyzer) target(u *unit, src source, expr ast.Expr) (string, string) {
	if obj := object(&u.info, expr); obj != nil {
		return a.ids[obj.Pos()], "types"
	}
	if sel, ok := expr.(*ast.SelectorExpr); ok {
		return a.names[importedPath(u, src, sel)][sel.Sel.Name], "syntax"
	}
	return "", ""
}

func (a *analyzer) addRef(u *unit, src source, loc location, from string, expr ast.Expr, kind string) {
	if to, resolution := a.target(u, src, expr); from != "" && to != "" {
		u.Refs = append(u.Refs, reference{loc, from, to, kind, resolution})
	}
}

var routePattern = regexp.MustCompile(`^(?:/|[A-Z]+ /)`)

var routeCalls = map[string]bool{
	"HandleFunc": true, "Handle": true, "GET": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true,
	"Get": true, "Post": true, "Put": true, "Patch": true, "Delete": true,
}

func (a *analyzer) scanCall(u *unit, src source, loc location, call *ast.CallExpr, callee ast.Expr, resolvedReceiver bool) {
	mark := func(reason string) { u.Dynamic = append(u.Dynamic, dynamicSite{loc, reason}) }
	var name string
	switch expr := callee.(type) {
	case *ast.Ident:
		name = expr.Name
	case *ast.SelectorExpr:
		name = expr.Sel.Name
		if isReflectDispatch(name) && (importedPath(u, src, expr) == "reflect" ||
			isReflectReceiver(u, src, expr.X, make(map[*ast.Object]bool))) {
			mark("reflect")
		}
		switch importedPath(u, src, expr) {

		case "plugin":
			if name == "Open" {
				mark("plugin")
			}
		}
		if selection := u.info.Selections[expr]; selection != nil && types.IsInterface(selection.Recv()) && !resolvedReceiver {
			mark("interface-call")
		}
	case *ast.IndexExpr:
		typ := u.info.TypeOf(expr.X)
		if typ == nil {
			mark("map-func-dispatch")
		} else if _, ok := typ.Underlying().(*types.Map); ok {
			mark("map-func-dispatch")
		}
	}

	if routeCalls[name] && len(call.Args) >= 2 {
		if lit, ok := unparen(call.Args[0]).(*ast.BasicLit); ok {
			if pattern, err := strconv.Unquote(lit.Value); err == nil && routePattern.MatchString(pattern) {
				var handler *string
				if id, _ := a.target(u, src, callable(call.Args[1], &u.info)); id != "" {
					handler = &id
				}
				u.Registrations = append(u.Registrations, registration{loc, name, pattern, handler})
			}
		}
	}
	if strings.HasPrefix(name, "Register") && strings.HasSuffix(name, "Server") && len(name) > len("RegisterServer") && len(call.Args) >= 2 {
		if id := a.implType(u, src, call.Args[1]); id != "" {
			u.GRPC = append(u.GRPC, grpcRegistration{loc, name, id})
		}
	}
}

func (a *analyzer) implType(u *unit, src source, expr ast.Expr) string {
	expr = unparen(expr)
	typ := u.info.TypeOf(expr)
	if pointer, ok := typ.(*types.Pointer); ok {
		typ = pointer.Elem()
	}
	switch typ := typ.(type) {
	case *types.Named:
		return a.ids[typ.Obj().Pos()]
	case interface{ Obj() *types.TypeName }:
		return a.ids[typ.Obj().Pos()]
	}
	switch expr := expr.(type) {
	case *ast.UnaryExpr:
		return a.implType(u, src, expr.X)
	case *ast.CompositeLit:
		if expr.Type != nil {
			return a.implType(u, src, expr.Type)
		}
	case *ast.CallExpr:
		if id, ok := unparen(expr.Fun).(*ast.Ident); ok && id.Name == "new" && len(expr.Args) == 1 {
			return a.implType(u, src, expr.Args[0])
		}
	}
	if _, ok := object(&u.info, expr).(*types.TypeName); ok {
		id, _ := a.target(u, src, expr)
		return id
	}
	return ""
}

func unparen(expr ast.Expr) ast.Expr {
	for {
		paren, ok := expr.(*ast.ParenExpr)
		if !ok {
			return expr
		}
		expr = paren.X
	}
}
