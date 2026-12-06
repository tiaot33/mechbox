//go:build !production && !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"github.com/tiaot33/mechbox/internal/library/platformtest"
)

// wslEnv 是非生产构建在 macOS / Linux 上模拟 WSL 发行版的环境变量。
// 逗号分隔每一项：<发行版> 用数据库同目录 wsl/<发行版> 作独立主目录，<发行版>=<目录> 指定主目录，<发行版>=- 模拟发行版不可用。
const wslEnv = "MECHBOX_WSL"

func configureDevWSL(libraryPath string) (func(), error) {
	raw := os.Getenv(wslEnv)
	if strings.TrimSpace(raw) == "" {
		return func() {}, nil
	}
	absLibrary, err := filepath.Abs(libraryPath)
	if err != nil {
		return nil, fmt.Errorf("resolve library path for %s: %w", wslEnv, err)
	}
	distros, err := parseDevWSL(raw, filepath.Join(filepath.Dir(absLibrary), "wsl"))
	if err != nil {
		return nil, err
	}
	return platformtest.EmulateWSLDistros(distros), nil
}

func parseDevWSL(raw, baseDir string) ([]platformtest.WSLDistro, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var distros []platformtest.WSLDistro
	for item := range strings.SplitSeq(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			return nil, fmt.Errorf("invalid %s %q: empty entry", wslEnv, raw)
		}
		name, value, hasValue := strings.Cut(item, "=")
		name = strings.TrimSpace(name)
		value = strings.TrimSpace(value)
		if !validWSLDistroName(name) {
			return nil, fmt.Errorf("invalid %s distribution name %q", wslEnv, name)
		}
		if slices.ContainsFunc(distros, func(d platformtest.WSLDistro) bool { return strings.EqualFold(d.Name, name) }) {
			return nil, fmt.Errorf("invalid %s %q: duplicate distribution %q", wslEnv, raw, name)
		}
		switch {
		case !hasValue:
			distros = append(distros, platformtest.WSLDistro{
				Name: name,
				Home: filepath.Join(baseDir, name),
			})
		case value == "-":
			distros = append(distros, platformtest.WSLDistro{
				Name:        name,
				Unavailable: true,
			})
		case value == "":
			return nil, fmt.Errorf("invalid %s entry %q: empty home path (use %s=- to simulate an unavailable distribution)", wslEnv, item, name)
		default:
			home, err := filepath.Abs(value)
			if err != nil {
				return nil, fmt.Errorf("resolve %s home for %q: %w", wslEnv, name, err)
			}
			distros = append(distros, platformtest.WSLDistro{
				Name: name,
				Home: home,
			})
		}
	}
	return distros, nil
}

func validWSLDistroName(name string) bool {
	return name != "" &&
		filepath.IsLocal(name) &&
		!strings.ContainsAny(name, `/\:`) &&
		!strings.ContainsFunc(name, unicode.IsSpace) &&
		!strings.HasPrefix(strings.ToLower(name), "docker-desktop")
}
