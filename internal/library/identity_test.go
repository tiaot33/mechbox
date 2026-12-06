package library

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

func TestIdentityGuardsAreCentralized(t *testing.T) {
	t.Parallel()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") || name == "identity.go" {
			continue
		}
		parsed, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(parsed, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			switch sel.Sel.Name {
			case "InsertSkill":
				pos := fset.Position(sel.Pos())
				t.Errorf("%s:%d calls InsertSkill directly; all skill creation must go through ingestSkill in identity.go", pos.Filename, pos.Line)
			case "VersionsWithFile":
				pos := fset.Position(sel.Pos())
				t.Errorf("%s:%d calls VersionsWithFile directly; all skill identity matching must go through identity.go", pos.Filename, pos.Line)
			}
			return true
		})
	}
}
