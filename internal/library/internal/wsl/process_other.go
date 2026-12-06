//go:build !windows

package wsl

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

func shellCommand(distro string) (*exec.Cmd, error) {
	e := emulated.Load()
	if e == nil {
		return nil, errors.ErrUnsupported
	}
	if e.shell != "" {
		return exec.Command(e.shell), nil
	}
	d, ok := findDistro(e.distros, distro)
	if !ok {
		return nil, errors.New("no such distribution")
	}
	if d.Unavailable {
		return nil, errors.New("distribution is unavailable")
	}
	if d.Home == "" {
		return nil, errors.New("distribution has no home directory")
	}
	absHome, err := filepath.Abs(d.Home)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(absHome, 0o755); err != nil {
		return nil, err
	}
	home, err := filepath.EvalSymlinks(absHome)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command("sh")
	cmd.Dir = home
	cmd.Env = withHome(os.Environ(), home)
	return cmd, nil
}

func commandKey(distro string) string {
	e := emulated.Load()
	if e == nil {
		return ""
	}
	prefix := strconv.FormatUint(e.id, 10) + ":"
	if e.shell != "" {
		return prefix + e.shell
	}
	d, ok := findDistro(e.distros, distro)
	if !ok {
		return prefix + "missing"
	}
	if d.Unavailable {
		return prefix + "unavailable"
	}
	return prefix + d.Home
}

func listDistros(context.Context) ([]byte, error) {
	e := emulated.Load()
	if e == nil {
		return nil, nil
	}
	if e.shell != "" {
		return []byte("test\ndocker-desktop\n"), nil
	}
	var b strings.Builder
	for _, d := range e.distros {
		b.WriteString(d.Name)
		b.WriteByte('\n')
	}
	return []byte(b.String()), nil
}

func findDistro(distros []Distro, name string) (Distro, bool) {
	index := slices.IndexFunc(distros, func(d Distro) bool {
		return strings.EqualFold(d.Name, name)
	})
	if index < 0 {
		return Distro{}, false
	}
	return distros[index], true
}

func withHome(environ []string, home string) []string {
	filtered := make([]string, 0, len(environ)+1)
	for _, entry := range environ {
		if !strings.HasPrefix(entry, "HOME=") {
			filtered = append(filtered, entry)
		}
	}
	return append(filtered, "HOME="+home)
}
