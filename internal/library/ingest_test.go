package library

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

func TestInsertSkillOnlyCalledInsideIngestGuard(t *testing.T) {
	t.Parallel()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") || name == "ingest.go" {
			continue
		}
		parsed, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(parsed, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if ok && sel.Sel.Name == "InsertSkill" {
				pos := fset.Position(sel.Pos())
				t.Errorf("%s:%d calls InsertSkill directly; all skill creation must go through ingestSkill in ingest.go", pos.Filename, pos.Line)
			}
			return true
		})
	}
}
