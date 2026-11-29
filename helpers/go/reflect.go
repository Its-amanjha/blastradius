package main

import "go/ast"

func isReflectDispatch(name string) bool {
	switch name {
	case "Call", "CallSlice", "MethodByName", "Method":
		return true
	}
	return false
}

// Follow reflect constructors, method chains and local bindings syntactically.
// go/types cannot provide receiver types from the empty reflect stub.
func isReflectReceiver(u *unit, src source, expr ast.Expr, seen map[*ast.Object]bool) bool {
	switch expr := unparen(expr).(type) {
	case *ast.CallExpr:
		sel, ok := unparen(expr.Fun).(*ast.SelectorExpr)
		if !ok {
			return false
		}
		if importedPath(u, src, sel) == "reflect" {
			switch sel.Sel.Name {
			case "ValueOf", "TypeOf", "Value", "Zero", "New", "NewAt", "Indirect",
				"MakeFunc", "MakeMap", "MakeMapWithSize", "MakeSlice", "MakeChan",
				"Append", "AppendSlice", "PointerTo", "PtrTo", "SliceOf", "ArrayOf",
				"MapOf", "ChanOf", "FuncOf", "StructOf", "TypeFor":
				return true
			}
			return false
		}
		switch sel.Sel.Name {
		case "Elem", "Addr", "Field", "FieldByName", "FieldByIndex", "Index",
			"Method", "MethodByName", "MapIndex", "Slice", "Slice3", "Convert":
			return isReflectReceiver(u, src, sel.X, seen)
		}
	case *ast.CompositeLit:
		return isReflectType(u, src, expr.Type)
	case *ast.Ident:
		obj := expr.Obj
		if obj == nil || seen[obj] {
			return false
		}
		seen[obj] = true
		switch decl := obj.Decl.(type) {
		case *ast.Field:
			return isReflectType(u, src, decl.Type)
		case *ast.ValueSpec:
			if isReflectType(u, src, decl.Type) {
				return true
			}
			for i, name := range decl.Names {
				if name.Obj == obj && i < len(decl.Values) {
					return isReflectReceiver(u, src, decl.Values[i], seen)
				}
			}
		case *ast.AssignStmt:
			for i, lhs := range decl.Lhs {
				if id, ok := lhs.(*ast.Ident); ok && id.Obj == obj && i < len(decl.Rhs) {
					return isReflectReceiver(u, src, decl.Rhs[i], seen)
				}
			}
		}
	}
	return false
}

func isReflectType(u *unit, src source, expr ast.Expr) bool {
	sel, ok := unparen(expr).(*ast.SelectorExpr)
	return ok && (sel.Sel.Name == "Value" || sel.Sel.Name == "Type") && importedPath(u, src, sel) == "reflect"
}
