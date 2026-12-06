//go:build production || windows

package main

func configureDevWSL(string) (func(), error) {
	return func() {}, nil
}
