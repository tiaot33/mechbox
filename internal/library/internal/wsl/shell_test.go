//go:build !windows

package wsl

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func localShells(t *testing.T) []string {
	t.Helper()
	var shells []string
	for _, name := range []string{"sh", "dash"} {
		if path, err := exec.LookPath(name); err == nil {
			shells = append(shells, path)
		}
	}
	if len(shells) == 0 {
		t.Skip("no POSIX shell")
	}
	return shells
}

func eachShell(t *testing.T, test func(t *testing.T)) {
	for _, shell := range localShells(t) {
		t.Run(shell, func(t *testing.T) {
			t.Cleanup(Emulate(shell))
			test(t)
		})
	}
}

func TestRunReturnsOutputExactly(t *testing.T) {
	eachShell(t, func(t *testing.T) {
		ctx := context.Background()
		args := []string{"it's", "two\nlines", "技能 $HOME `x`", ""}
		output, err := Run(ctx, "test", `for a in "$@"; do printf '%s\0' "$a"; done; printf '\n\n'`, args...)
		if err != nil {
			t.Fatal(err)
		}
		want := strings.Join(args, "\x00") + "\x00\n\n"
		if string(output) != want {
			t.Fatalf("output = %q, want %q", output, want)
		}
		big, err := Run(ctx, "test", `i=0; while [ $i -lt 20000 ]; do printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n'; i=$((i+1)); done`)
		if err != nil {
			t.Fatal(err)
		}
		if len(big) != 20000*64 || !bytes.HasSuffix(big, []byte("abcde\n")) {
			t.Fatalf("big output has %d bytes", len(big))
		}
	})
}

func TestRunReportsExitStatusAndStderr(t *testing.T) {
	eachShell(t, func(t *testing.T) {
		ctx := context.Background()
		output, err := Run(ctx, "test", `printf partial; echo broken >&2; exit 3`)
		if Status(err) != 3 || string(output) != "partial" {
			t.Fatalf("output %q, err %v", output, err)
		}
		if exit, ok := errors.AsType[*ExitError](err); !ok || strings.TrimSpace(exit.Stderr) != "broken" {
			t.Fatalf("err = %#v", err)
		}
		if output, err := Run(ctx, "test", `printf after`); err != nil || string(output) != "after" {
			t.Fatalf("session not reusable: %q %v", output, err)
		}
	})
}

func TestRunCancelRestartsSession(t *testing.T) {
	eachShell(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		if _, err := Run(ctx, "test", `sleep 5`); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err = %v", err)
		}
		if output, err := Run(context.Background(), "test", `printf again`); err != nil || string(output) != "again" {
			t.Fatalf("after cancel: %q %v", output, err)
		}
	})
}

func TestRunReportsDeadShell(t *testing.T) {
	script := filepath.Join(t.TempDir(), "wsl")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho no such distribution >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(Emulate(script))
	_, err := Run(context.Background(), "gone", `true`)
	if !errors.Is(err, ErrUnavailable) || !strings.Contains(err.Error(), "no such distribution") {
		t.Fatalf("err = %v", err)
	}
}

func TestSplitAndJoin(t *testing.T) {
	for input, want := range map[string][2]string{
		`\\wsl.localhost\Ubuntu\home\me\.claude`: {"Ubuntu", "/home/me/.claude"},
		`\\WSL$\Ubuntu-24.04\home\me\`:           {"Ubuntu-24.04", "/home/me"},
		`//wsl.localhost/Alpine/root/../tmp`:     {"Alpine", "/tmp"},
		`\\wsl.localhost\Debian`:                 {"Debian", "/"},
	} {
		distro, linux, ok := Split(input)
		if !ok || distro != want[0] || linux != want[1] {
			t.Errorf("Split(%q) = %q %q %v", input, distro, linux, ok)
		}
	}
	for _, input := range []string{`C:\Users\me`, `\\server\share\x`, `\\wsl.localhost\`, "/home/me"} {
		if IsPath(input) {
			t.Errorf("IsPath(%q) = true", input)
		}
	}
	if got := Join("Ubuntu", "/home/me/.claude/skills"); got != `\\wsl.localhost\Ubuntu\home\me\.claude\skills` {
		t.Errorf("Join = %q", got)
	}
	if got := Join("Ubuntu", "/"); got != `\\wsl.localhost\Ubuntu\` {
		t.Errorf("Join root = %q", got)
	}
}

func TestDecodeOutputUTF16(t *testing.T) {
	utf16le := []byte{0xff, 0xfe, 'U', 0, 'b', 0, '\r', 0, '\n', 0, 'A', 0}
	if got := decodeOutput(utf16le); got != "Ub\r\nA" {
		t.Fatalf("decodeOutput = %q", got)
	}
}

func TestQueryReturnsTextExactly(t *testing.T) {
	eachShell(t, func(t *testing.T) {
		ctx := context.Background()
		output, err := Query(ctx, "test", `printf '%s\n\n' "$1"`, "技能 x1 xx")
		if err != nil || output != "技能 x1 xx\n\n" {
			t.Fatalf("output = %q, %v", output, err)
		}
		output, err = Query(ctx, "test", `printf 'x0'; echo 失败 >&2; exit 4`)
		if Status(err) != 4 || output != "x0" {
			t.Fatalf("output %q, err %v", output, err)
		}
		if exit, ok := errors.AsType[*ExitError](err); !ok || strings.TrimSpace(exit.Stderr) != "失败" {
			t.Fatalf("err = %#v", err)
		}
		if output, err := Query(ctx, "test", `true`); err != nil || output != "" {
			t.Fatalf("empty output = %q, %v", output, err)
		}
	})
}

func TestDistrosSkipsMessagesAndDocker(t *testing.T) {
	t.Cleanup(Emulate("sh"))
	distros, err := Distros(context.Background())
	if err != nil || len(distros) != 1 || distros[0] != "test" {
		t.Fatalf("Distros = %v, %v", distros, err)
	}
}

func TestEmulateDistrosIsolatesHomesAndUnavailable(t *testing.T) {
	localShells(t)
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ubuntuHome := filepath.Join(root, "ubuntu")
	debianHome := filepath.Join(root, "debian")
	restore := EmulateDistros([]Distro{
		{Name: "Ubuntu", Home: ubuntuHome},
		{Name: "Debian", Home: debianHome},
		{Name: "Broken", Unavailable: true},
	})
	defer restore()

	ctx := t.Context()
	distros, err := Distros(ctx)
	if err != nil || !slices.Equal(distros, []string{"Ubuntu", "Debian", "Broken"}) {
		t.Fatalf("Distros = %v, %v", distros, err)
	}
	gotUbuntu, err := Home(ctx, "ubuntu")
	if err != nil || gotUbuntu != Join("ubuntu", ubuntuHome) {
		t.Fatalf("Home(ubuntu) = %q, %v; want %q", gotUbuntu, err, Join("ubuntu", ubuntuHome))
	}
	gotDebian, err := Home(ctx, "Debian")
	if err != nil || gotDebian != Join("Debian", debianHome) {
		t.Fatalf("Home(Debian) = %q, %v; want %q", gotDebian, err, Join("Debian", debianHome))
	}
	if _, err := Run(ctx, "Ubuntu", `printf hi >"$HOME/marker"`); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(ubuntuHome, "marker")); err != nil {
		t.Fatalf("marker missing in Ubuntu home: %v", err)
	}
	if _, err := os.Stat(filepath.Join(debianHome, "marker")); !os.IsNotExist(err) {
		t.Fatalf("Debian home was touched: %v", err)
	}
	if _, err := Home(ctx, "Broken"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Home(Broken) = %v; want ErrUnavailable", err)
	}
	if _, err := Home(ctx, "Missing"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Home(Missing) = %v; want ErrUnavailable", err)
	}

	restore()
	after, err := Distros(ctx)
	if err != nil || len(after) != 0 {
		t.Fatalf("Distros after restore = %v, %v; want empty", after, err)
	}
}

func TestRunCancelledAsTheRequestStartsKeepsTheSessionUsable(t *testing.T) {
	eachShell(t, func(t *testing.T) {
		for i := range 100 {
			ctx, cancel := context.WithCancel(context.Background())
			go func() {
				time.Sleep(time.Duration(i%10) * 20 * time.Microsecond)
				cancel()
			}()
			_, _ = Run(ctx, "test", `sleep 1`)
			cancel()
		}
		if output, err := Run(context.Background(), "test", `printf again`); err != nil || string(output) != "again" {
			t.Fatalf("after cancelling: %q %v", output, err)
		}
	})
}
