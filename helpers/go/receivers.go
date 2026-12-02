package main

import (
	"go/ast"
	"go/token"
	"go/types"
)

// Local receiver facts describe only variables initialized once in this body.
// Parameters, field receivers and address-taken variables remain open.
func localWrites(root ast.Node) map[*ast.Object]bool {
	writes := make(map[*ast.Object]bool)
	add := func(expr ast.Expr, declaration ast.Node) {
		if id, ok := unparen(expr).(*ast.Ident); ok && id.Obj != nil && id.Obj.Decl != declaration {
			writes[id.Obj] = true
		}
	}
	ast.Inspect(root, func(node ast.Node) bool {
		switch node := node.(type) {
		case *ast.AssignStmt:
			for _, lhs := range node.Lhs {
				var declaration ast.Node
				if node.Tok == token.DEFINE {
					declaration = node
				}
				add(lhs, declaration)
			}
		case *ast.RangeStmt:
			if node.Key != nil {
				add(node.Key, nil)
			}
			if node.Value != nil {
				add(node.Value, nil)
			}
		case *ast.IncDecStmt:
			add(node.X, nil)
		case *ast.UnaryExpr:
			if node.Op == token.AND {
				add(node.X, nil)
			}
		}
		return true
	})
	return writes
}

func localConcrete(info *types.Info, expr ast.Expr, writes map[*ast.Object]bool) types.Type {
	seen := make(map[*ast.Object]bool)
	for expr != nil {
		expr = unparen(expr)
		t := info.TypeOf(expr)
		if t == nil {
			return nil
		}
		if !types.IsInterface(t) {
			return t
		}
		switch value := expr.(type) {
		case *ast.CallExpr:
			if len(value.Args) != 1 || !info.Types[value.Fun].IsType() {
				return nil
			}
			expr = value.Args[0]
		case *ast.Ident:
			obj := value.Obj
			if obj == nil || writes[obj] || seen[obj] {
				return nil
			}
			// Package variables can also be mutated outside the current body.
			if variable, ok := info.Uses[value].(*types.Var); !ok ||
				variable.Pkg() == nil || variable.Parent() == variable.Pkg().Scope() {
				return nil
			}
			seen[obj] = true
			switch decl := obj.Decl.(type) {
			case *ast.ValueSpec:
				if len(decl.Names) != 1 || len(decl.Values) != 1 {
					return nil
				}
				expr = decl.Values[0]
			case *ast.AssignStmt:
				if len(decl.Lhs) != 1 || len(decl.Rhs) != 1 || decl.Tok != token.DEFINE {
					return nil
				}
				expr = decl.Rhs[0]
			default:
				return nil
			}
		default:
			return nil
		}
	}
	return nil
}

func (a *analyzer) concreteMethod(u *unit, expr *ast.SelectorExpr, writes map[*ast.Object]bool) string {
	sel := u.info.Selections[expr]
	if sel == nil || sel.Kind() != types.MethodVal || !types.IsInterface(sel.Recv()) {
		return ""
	}
	concrete := localConcrete(&u.info, expr.X, writes)
	if concrete == nil || !types.AssignableTo(concrete, sel.Recv()) {
		return ""
	}
	obj, index, _ := types.LookupFieldOrMethod(concrete, false, sel.Obj().Pkg(), expr.Sel.Name)
	if method, ok := obj.(*types.Func); ok && len(index) == 1 {
		return a.ids[method.Pos()]
	}
	return ""
}
