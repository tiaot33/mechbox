package wsl

import (
	"slices"
	"sync/atomic"
)

type Distro struct {
	Name        string
	Home        string
	Unavailable bool
}

type emulation struct {
	id      uint64
	shell   string
	distros []Distro
}

var (
	emulated    atomic.Pointer[emulation]
	emulationID atomic.Uint64
)

func Emulate(shell string) (restore func()) {
	var next *emulation
	if shell != "" {
		next = &emulation{id: emulationID.Add(1), shell: shell}
	}
	previous := emulated.Swap(next)
	return func() { emulated.Store(previous) }
}

func EmulateDistros(distros []Distro) (restore func()) {
	var next *emulation
	if len(distros) > 0 {
		next = &emulation{id: emulationID.Add(1), distros: slices.Clone(distros)}
	}
	previous := emulated.Swap(next)
	return func() { emulated.Store(previous) }
}
