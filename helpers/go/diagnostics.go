package main

import (
	"go/ast"
	"go/token"
	"go/types"
	"strings"
)

func (a *analyzer) addTypeErrors(u *unit, diagnostics []error) {
	if len(diagnostics) == 0 {
		return
	}
	paths := make(map[string]string, len(u.files))
	stubSelectors := make(map[token.Pos]string)
	for _, src := range u.files {
		paths[a.fset.PositionFor(src.file.Pos(), false).Filename] = src.path
		ast.Inspect(src.file, func(node ast.Node) bool {
			sel, ok := node.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			importPath := importedPath(u, src, sel)
			if importPath == "" || a.units[importPath] != nil || a.inModule(importPath) {
				return true
			}
			id := sel.X.(*ast.Ident)
			stubSelectors[sel.Sel.Pos()] = "undefined: " + id.Name + "." + sel.Sel.Name
			return true
		})
	}
	for _, err := range diagnostics {
		typeErr, ok := err.(types.Error)
		if !ok {
			u.Errors = append(u.Errors, err.Error())
			continue
		}
		// Match the unresolved selector at this position so genuine errors
		// on locals and in-module package selectors remain visible.
		if message := stubSelectors[typeErr.Pos]; message != "" && typeErr.Msg == message {
			continue
		}
		pos := a.fset.PositionFor(typeErr.Pos, false)
		if rel, ok := paths[pos.Filename]; ok {
			pos.Filename = rel
		}
		u.Errors = append(u.Errors, pos.String()+": "+typeErr.Msg)
	}
}

// inModule reports whether an import path belongs to the project: it is the
// primary module path or one of the workspace's module paths.
func (a *analyzer) inModule(importPath string) bool {
	matches := func(prefix string) bool {
		return prefix != "" && (importPath == prefix || strings.HasPrefix(importPath, prefix+"/"))
	}
	if matches(a.modulePath) {
		return true
	}
	for _, prefix := range a.modulePaths {
		if matches(prefix) {
			return true
		}
	}
	return false
}
