//go:build !production && !windows

package main

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/tiaot33/mechbox/internal/library"
	"github.com/tiaot33/mechbox/internal/library/platformtest"
)

func TestParseDevWSL(t *testing.T) {
	t.Parallel()
	base := "/seed/wsl"
	custom := filepath.Join(t.TempDir(), "custom-ubuntu")

	if got, err := parseDevWSL("   ", base); err != nil || got != nil {
		t.Fatalf("parseDevWSL(blank) = %v, %v; want nil, nil", got, err)
	}

	got, err := parseDevWSL(" Ubuntu , Debian=- , Alpine="+custom+" ", base)
	if err != nil {
		t.Fatalf("parseDevWSL: %v", err)
	}
	want := []platformtest.WSLDistro{
		{Name: "Ubuntu", Home: filepath.Join(base, "Ubuntu")},
		{Name: "Debian", Unavailable: true},
		{Name: "Alpine", Home: custom},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseDevWSL = %+v; want %+v", got, want)
	}

	for _, bad := range []string{
		",",
		"Ubuntu,",
		"=/tmp/x",
		"Ubuntu=",
		"../escape",
		"Ubuntu/24",
		`Ubuntu\24`,
		"Ubuntu:24",
		"My Ubuntu",
		"docker-desktop",
		"Docker-Desktop-Data",
		"Ubuntu,ubuntu",
	} {
		if _, err := parseDevWSL(bad, base); err == nil {
			t.Errorf("parseDevWSL(%q) succeeded; want error", bad)
		}
	}
}

func TestDevWSLUnsetHasNoSideEffects(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(wslEnv, "")

	seedDir := t.TempDir()
	s := startServices(t, filepath.Join(seedDir, "library.db"))
	distros, err := s.lib.ListWSLDistros(t.Context())
	if err != nil || len(distros) != 0 {
		t.Fatalf("ListWSLDistros = %v, %v; want empty", distros, err)
	}
	if _, err := os.Stat(filepath.Join(seedDir, "wsl")); !os.IsNotExist(err) {
		t.Fatalf("unexpected wsl directory when %s is unset: %v", wslEnv, err)
	}
}

func TestDevWSLRejectsInvalidEnvAtOpen(t *testing.T) {
	t.Setenv(wslEnv, "Ubuntu=")
	if lib, _, err := openServiceLibrary(tempLibrary(t)); err == nil {
		_ = lib.Close()
		t.Fatalf("openServiceLibrary succeeded with invalid %s", wslEnv)
	}
}

func TestDevWSLEndToEndSwitchInstallFallbackAndRecover(t *testing.T) {
	nativeHome, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	seedDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", nativeHome)
	dbPath := filepath.Join(seedDir, "library.db")

	sourceDir := filepath.Join(t.TempDir(), "src", "demo")
	if err := os.MkdirAll(sourceDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, "SKILL.md"), []byte("---\nname: demo\ndescription: test skill\n---\n\n# demo\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 第一次启动：Ubuntu 可用(主目录落在 <seedDir>/wsl/Ubuntu)，Debian 标为不可用。
	t.Setenv(wslEnv, "Ubuntu,Debian=-")
	s1 := startServices(t, dbPath)
	ctx := t.Context()

	distros, err := s1.lib.ListWSLDistros(ctx)
	if err != nil || !slices.Equal(distros, []string{"Ubuntu", "Debian"}) {
		t.Fatalf("ListWSLDistros = %v, %v; want [Ubuntu Debian]", distros, err)
	}

	settings := s1.app.Settings()
	settings.WSLDistro = "Ubuntu"
	if _, err := s1.app.SaveSettings(ctx, settings); err != nil {
		t.Fatalf("SaveSettings(Ubuntu): %v", err)
	}
	wantUbuntuHome := `\\wsl.localhost\Ubuntu` + strings.ReplaceAll(filepath.Join(seedDir, "wsl", "Ubuntu"), "/", `\`)
	if got := s1.lib.HomeDirectory(); got != wantUbuntuHome {
		t.Fatalf("HomeDirectory = %q; want %q", got, wantUbuntuHome)
	}

	preview, err := s1.lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: sourceDir})
	if err != nil {
		t.Fatalf("PreviewFetch: %v", err)
	}
	fetched, err := s1.lib.Fetch(ctx, preview.ID, []string{"demo"})
	if err != nil || len(fetched) != 1 {
		t.Fatalf("Fetch = %v, %v", fetched, err)
	}
	claude := library.GlobalScope(library.AgentClaudeCode)
	if err := s1.lib.Install(ctx, fetched[0].ID, claude, library.InstallOptions{}); err != nil {
		t.Fatalf("Install: %v", err)
	}
	if _, err := os.Stat(filepath.Join(seedDir, "wsl", "Ubuntu", ".claude", "skills", "demo", "SKILL.md")); err != nil {
		t.Fatalf("skill not written under isolated Ubuntu home: %v", err)
	}
	if entries, err := os.ReadDir(nativeHome); err != nil || len(entries) != 0 {
		t.Fatalf("native HOME was touched: %v, %v", entries, err)
	}

	// 切换到不可用发行版 Debian 应返回 FailedPrecondition 且保持原选择。
	settings.WSLDistro = "Debian"
	if _, err := s1.app.SaveSettings(ctx, settings); !library.IsCode(err, library.FailedPrecondition) {
		t.Fatalf("SaveSettings(Debian=-) = %v; want FailedPrecondition", err)
	}
	if got := s1.app.Settings().WSLDistro; got != "Ubuntu" {
		t.Fatalf("WSLDistro after failed switch = %q; want Ubuntu", got)
	}
	s1.stop(t)

	// 第二次启动：把已选的 Ubuntu 标为不可用，验证启动时回退本机主目录并暴露 WSLDistroError。
	t.Setenv(wslEnv, "Ubuntu=-")
	s2 := startServices(t, dbPath)
	if got := s2.app.Settings().WSLDistro; got != "Ubuntu" {
		t.Fatalf("stored WSLDistro = %q; want Ubuntu", got)
	}
	if s2.app.WSLDistroError() == "" {
		t.Fatal("WSLDistroError() is empty; want startup failure recorded")
	}
	if got := s2.lib.HomeDirectory(); got != nativeHome {
		t.Fatalf("HomeDirectory during fallback = %q; want %q", got, nativeHome)
	}
	if err := s2.app.RetryWSLDistro(ctx); !library.IsCode(err, library.FailedPrecondition) {
		t.Fatalf("RetryWSLDistro while unavailable = %v; want FailedPrecondition", err)
	}
	s2.stop(t)

	// 第三次启动：Ubuntu 恢复可用，启动即打开隔离目录且之前的安装保持完好。
	t.Setenv(wslEnv, "Ubuntu")
	s3 := startServices(t, dbPath)
	if got := s3.app.WSLDistroError(); got != "" {
		t.Fatalf("WSLDistroError() after recovery = %q; want empty", got)
	}
	if got := s3.lib.HomeDirectory(); got != wantUbuntuHome {
		t.Fatalf("HomeDirectory after recovery = %q; want %q", got, wantUbuntuHome)
	}
	inspections, err := s3.lib.InspectSkillScopes(ctx, library.SkillScopeFilter{SkillID: fetched[0].ID})
	if err != nil || len(inspections) != 1 || inspections[0].Status != library.SkillScopeCurrent {
		t.Fatalf("InspectSkillScopes after recovery = %+v, %v; want current", inspections, err)
	}
}
