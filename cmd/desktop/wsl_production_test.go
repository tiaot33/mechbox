//go:build production && !windows

package main

import (
	"path/filepath"
	"testing"

	"github.com/tiaot33/mechbox/internal/library"
)

func TestProductionBuildIgnoresDevWSLEnv(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("MECHBOX_WSL", "Ubuntu,Debian=-")

	s := startServices(t, filepath.Join(t.TempDir(), "library.db"))
	ctx := t.Context()
	distros, err := s.lib.ListWSLDistros(ctx)
	if err != nil || len(distros) != 0 {
		t.Fatalf("ListWSLDistros in production build = %v, %v; want empty", distros, err)
	}
	settings := s.app.Settings()
	settings.WSLDistro = "Ubuntu"
	if _, err := s.app.SaveSettings(ctx, settings); !library.IsCode(err, library.FailedPrecondition) {
		t.Fatalf("SaveSettings(Ubuntu) in production build = %v; want FailedPrecondition", err)
	}
}
