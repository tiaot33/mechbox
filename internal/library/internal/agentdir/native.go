package agentdir

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/tiaot33/mechbox/internal/library/internal/process"
	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
)

type native struct{}

func (native) key() string { return "" }

func (native) modes() bool { return nativeModes() }

func (native) join(root, relative string) string {
	return filepath.Join(root, filepath.FromSlash(relative))
}

func (native) dir(path string) string { return filepath.Dir(path) }

func (native) base(path string) string { return filepath.Base(path) }

func (native) clean(path string) string { return filepath.Clean(path) }

func (native) isAbs(path string) bool { return filepath.IsAbs(path) }

func (native) abs(path string) (string, error) { return filepath.Abs(path) }

func (native) relative(root, path string) (string, bool) {
	relative, err := filepath.Rel(root, path)
	if err != nil || relative == "." || !filepath.IsLocal(relative) {
		return "", false
	}
	return filepath.ToSlash(relative), true
}

func (native) resolveLink(path, link string) string {
	if !filepath.IsAbs(link) {
		link = filepath.Join(filepath.Dir(path), link)
	}
	return filepath.Clean(link)
}

func (native) lstat(path string) (entry, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return entry{}, err
	}
	return entry{dir: info.IsDir(), link: info.Mode()&fs.ModeSymlink != 0}, nil
}

func (native) stat(path string) (entry, error) {
	info, err := os.Stat(path)
	if err != nil {
		return entry{}, err
	}
	return entry{dir: info.IsDir()}, nil
}

func (native) evalSymlinks(path string) (string, error) { return filepath.EvalSymlinks(path) }

func (native) readlink(path string) (string, error) { return os.Readlink(path) }

func (native) readFile(ctx context.Context, path string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return os.ReadFile(path)
}

func (native) sameEntry(a, b string) (bool, bool) {
	aInfo, aErr := os.Lstat(a)
	bInfo, bErr := os.Lstat(b)
	if aErr != nil || bErr != nil {
		return false, false
	}
	return os.SameFile(aInfo, bInfo), true
}

func (native) sameFolder(a, b string) (bool, bool) {
	aInfo, aErr := os.Stat(a)
	bInfo, bErr := os.Stat(b)
	if aErr != nil || bErr != nil {
		return false, false
	}
	return os.SameFile(aInfo, bInfo), true
}

func (native) foldsCase(path string) bool {
	for current := filepath.Clean(path); ; current = filepath.Dir(current) {
		base := filepath.Base(current)
		if swapped := swapCase(base); swapped != base {
			if info, err := os.Stat(current); err == nil {
				other, err := os.Stat(filepath.Join(filepath.Dir(current), swapped))
				return err == nil && os.SameFile(info, other)
			}
		}
		if filepath.Dir(current) == current {
			return false
		}
	}
}

func swapCase(name string) string {
	return strings.Map(func(r rune) rune {
		if upper := unicode.ToUpper(r); upper != r {
			return upper
		}
		return unicode.ToLower(r)
	}, name)
}

func (native) within(ctx context.Context, directories, targets []string) ([]bool, error) {
	var existing []os.FileInfo
	for _, directory := range directories {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if info, err := os.Stat(directory); err == nil && info.IsDir() {
			existing = append(existing, info)
		}
	}
	inside := make([]bool, len(targets))
	if len(existing) == 0 {
		return inside, nil
	}
	for i, target := range targets {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if resolved, err := filepath.EvalSymlinks(target); err == nil {
			target = resolved
		}
		for current := filepath.Dir(target); !inside[i]; current = filepath.Dir(current) {
			if info, err := os.Stat(current); err == nil {
				inside[i] = slices.ContainsFunc(existing, func(directory os.FileInfo) bool { return os.SameFile(info, directory) })
			}
			if filepath.Dir(current) == current {
				break
			}
		}
	}
	return inside, nil
}

func (n native) canonicalAll(ctx context.Context, paths []string) ([]string, error) {
	canonical := make([]string, len(paths))
	for i, path := range paths {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		canonical[i] = n.canonical(path)
	}
	return canonical, nil
}

func (native) canonical(path string) string {
	current, rest := filepath.Clean(path), ""
	for {
		if resolved, err := filepath.EvalSymlinks(current); err == nil {
			return filepath.Join(resolved, rest)
		}
		parent := filepath.Dir(current)
		if parent == current {
			return filepath.Join(current, rest)
		}
		rest = filepath.Join(filepath.Base(current), rest)
		current = parent
	}
}

func (native) inspect(ctx context.Context, folders []string, read *limits, visit func(int, FolderState) error) error {
	for i, folder := range folders {
		if err := ctx.Err(); err != nil {
			return err
		}
		exists, err := Exists(folder)
		if err != nil && read != nil {
			return fmt.Errorf("inspect target folder: %w", err)
		}
		resolved, err := native{}.stat(folder)
		state := FolderState{Path: folder, Exists: exists, Resolves: err == nil, Directory: err == nil && resolved.dir, LinkTarget: LinkTarget(folder)}
		for _, path := range LinkChain(folder) {
			state.chain = append(state.chain, hop{path: path})
		}
		if read != nil && exists {
			state.Files, state.Modified, state.Err = readNative(ctx, folder, *read)
			if errors.Is(state.Err, context.Canceled) || errors.Is(state.Err, context.DeadlineExceeded) {
				return state.Err
			}
		} else if read != nil {
			state.Err = ErrIrregularFile
		}
		if err := visit(i, state); err != nil {
			return err
		}
	}
	return nil
}

func readNative(ctx context.Context, root string, read limits) ([]skillfile.File, time.Time, error) {
	if _, err := os.Stat(root); errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) || errors.Is(err, syscall.ELOOP) {
		return nil, time.Time{}, ErrIrregularFile
	} else if err != nil {
		return nil, time.Time{}, fmt.Errorf("read installed files: %w", err)
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, time.Time{}, fmt.Errorf("read installed files: %w", err)
	}
	var files []skillfile.File
	var size int64
	var modified time.Time
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if path != root && skillfile.Ignored(entry.Name()) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return ErrIrregularFile
		}
		size += info.Size()
		if len(files) >= read.files || size > read.bytes {
			return ErrTooLarge
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if size += int64(len(content)) - info.Size(); size > read.bytes {
			return ErrTooLarge
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		files = append(files, skillfile.File{Path: filepath.ToSlash(relative), Content: content, Mode: skillfile.ModeOf(info.Mode())})
		if info.ModTime().After(modified) {
			modified = info.ModTime()
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, ErrIrregularFile) || errors.Is(err, ErrTooLarge) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, time.Time{}, err
		}
		return nil, time.Time{}, fmt.Errorf("read installed files: %w", err)
	}
	slices.SortFunc(files, func(a, b skillfile.File) int { return cmp.Compare(a.Path, b.Path) })
	return files, modified, nil
}

func (n native) listAll(ctx context.Context, directories []string) ([]Listing, error) {
	listings := make([]Listing, len(directories))
	for i, directory := range directories {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		listings[i].Folders, listings[i].Err = n.list(directory)
	}
	return listings, nil
}

func (native) list(directory string) ([]Folder, error) {
	entries, err := os.ReadDir(directory)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("list skill folders: %w", err)
	}
	var folders []Folder
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		path := filepath.Join(directory, entry.Name())
		info, err := os.Stat(path)
		if err != nil || !info.IsDir() {
			continue
		}
		manifest, err := os.Stat(filepath.Join(path, "SKILL.md"))
		if err != nil || !manifest.Mode().IsRegular() {
			continue
		}
		folder := Folder{Name: entry.Name(), Path: path}
		if entry.Type()&fs.ModeSymlink != 0 {
			if folder.Target, err = filepath.EvalSymlinks(path); err != nil {
				continue
			}
		}
		if manifest.Size() <= maxSkillMD {
			folder.SkillMD, _ = os.ReadFile(filepath.Join(path, "SKILL.md"))
		}
		if metadata, err := os.Stat(filepath.Join(path, filepath.FromSlash(codexMetadataFile))); err == nil && metadata.Mode().IsRegular() && metadata.Size() <= maxSkillMD {
			folder.CodexMetadata, _ = os.ReadFile(filepath.Join(path, filepath.FromSlash(codexMetadataFile)))
		}
		folders = append(folders, folder)
	}
	return folders, nil
}

func (native) committed(ctx context.Context, root, directory string) (map[string]bool, error) {
	command := process.Command(ctx, "git", "-c", "core.fsmonitor=false", "-C", root, "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", directory)
	command.Env = append(command.Env, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0")
	process.Hide(command)
	output, err := command.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, nil
	}
	return committedNames(output, directory), nil
}

func (native) mkdirStage(directory, stage string, mode fs.FileMode) error {
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return fmt.Errorf("create scope: %w", err)
	}
	if err := os.Mkdir(stage, mode); err != nil {
		return fmt.Errorf("stage skill folder: %w", err)
	}
	return nil
}

func (native) writeFiles(stage string, files []skillfile.File) error {
	for _, file := range files {
		if !filepath.IsLocal(file.Path) {
			return fmt.Errorf("invalid skill path: %s", file.Path)
		}
		path := filepath.Join(stage, filepath.FromSlash(file.Path))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return fmt.Errorf("create skill folder: %w", err)
		}
		mode := os.FileMode(0o644)
		if file.Mode == skillfile.ModeExecutable {
			mode = 0o755
		}
		if err := os.WriteFile(path, file.Content, mode); err != nil {
			return fmt.Errorf("write skill file: %w", err)
		}
	}
	return nil
}

func (native) syncFolder(ctx context.Context, folder string, files []skillfile.File) error {
	info, err := os.Lstat(folder)
	if err != nil {
		return fmt.Errorf("inspect skill folder: %w", err)
	}
	if info.Mode()&fs.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("sync skill folder: %w", ErrIrregularFile)
	}
	existingFiles := map[string]bool{}
	existingDirs := map[string]bool{}
	var dirOrder []string
	if err := filepath.WalkDir(folder, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if current == folder {
			return nil
		}
		if skillfile.Ignored(entry.Name()) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		relative, err := filepath.Rel(folder, current)
		if err != nil {
			return err
		}
		slashed := filepath.ToSlash(relative)
		if entry.IsDir() {
			existingDirs[slashed] = true
			dirOrder = append(dirOrder, slashed)
		} else {
			existingFiles[slashed] = true
		}
		return nil
	}); err != nil {
		return fmt.Errorf("scan skill folder: %w", err)
	}
	wantedFiles := make(map[string]bool, len(files))
	wantedDirs := map[string]bool{}
	for _, file := range files {
		wantedFiles[file.Path] = true
		for parent := pathDir(file.Path); parent != ""; parent = pathDir(parent) {
			wantedDirs[parent] = true
		}
	}
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if existingDirs[file.Path] {
			if err := (native{}).removeTree(filepath.Join(folder, filepath.FromSlash(file.Path))); err != nil {
				return fmt.Errorf("replace skill entry: %w", err)
			}
			delete(existingDirs, file.Path)
		}
		for parent := pathDir(file.Path); parent != ""; parent = pathDir(parent) {
			if existingFiles[parent] {
				if err := os.Remove(filepath.Join(folder, filepath.FromSlash(parent))); err != nil && !errors.Is(err, fs.ErrNotExist) {
					return fmt.Errorf("replace skill entry: %w", err)
				}
				delete(existingFiles, parent)
			}
		}
		target := filepath.Join(folder, filepath.FromSlash(file.Path))
		parentDir := filepath.Dir(target)
		if err := os.MkdirAll(parentDir, 0o755); err != nil {
			return fmt.Errorf("create skill folder: %w", err)
		}
		mode := os.FileMode(0o644)
		if file.Mode == skillfile.ModeExecutable {
			mode = 0o755
		}
		if err := writeAtomicFile(parentDir, target, file.Content, mode); err != nil {
			return fmt.Errorf("write skill file: %w", err)
		}
	}
	for existing := range existingFiles {
		if wantedFiles[existing] {
			continue
		}
		if err := os.Remove(filepath.Join(folder, filepath.FromSlash(existing))); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("remove obsolete skill file: %w", err)
		}
	}
	for i := len(dirOrder) - 1; i >= 0; i-- {
		dir := dirOrder[i]
		if wantedDirs[dir] || !existingDirs[dir] {
			continue
		}
		_ = os.Remove(filepath.Join(folder, filepath.FromSlash(dir)))
	}
	return nil
}

func pathDir(slashed string) string {
	index := strings.LastIndexByte(slashed, '/')
	if index < 0 {
		return ""
	}
	return slashed[:index]
}

func writeAtomicFile(dir, target string, content []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(dir, ".mechbox-write-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(name)
		}
	}()
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, mode); err != nil {
		return err
	}
	if err := os.Rename(name, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (native) copyTree(ctx context.Context, from, stage string) error {
	type directoryMode struct {
		path string
		mode fs.FileMode
	}
	var directories []directoryMode
	err := filepath.WalkDir(from, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return fmt.Errorf("copy skill folder: %w", walkErr)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		relative, err := filepath.Rel(from, path)
		if err != nil {
			return err
		}
		target := filepath.Join(stage, relative)
		info, err := entry.Info()
		if err != nil {
			return fmt.Errorf("copy skill folder: %w", err)
		}
		switch {
		case entry.IsDir():
			if err := os.MkdirAll(target, 0o755); err != nil {
				return fmt.Errorf("copy skill folder: %w", err)
			}
			directories = append(directories, directoryMode{path: target, mode: info.Mode().Perm()})
			return nil
		case info.Mode()&fs.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return fmt.Errorf("copy skill folder: %w", err)
			}
			return os.Symlink(link, target)
		case info.Mode().IsRegular():
			content, err := os.ReadFile(path)
			if err != nil {
				return fmt.Errorf("copy skill folder: %w", err)
			}
			if err := os.WriteFile(target, content, info.Mode().Perm()); err != nil {
				return fmt.Errorf("copy skill folder: %w", err)
			}
			return os.Chmod(target, info.Mode().Perm())
		default:
			return fmt.Errorf("copy skill folder: %w: %s", ErrIrregularFile, path)
		}
	})
	if err != nil {
		return err
	}
	for i := len(directories) - 1; i >= 0; i-- {
		if err := os.Chmod(directories[i].path, directories[i].mode); err != nil {
			return fmt.Errorf("copy skill folder: %w", err)
		}
	}
	return nil
}

func (native) rename(from, to string) error { return os.Rename(from, to) }

func (native) removeTree(path string) error {
	_ = filepath.WalkDir(path, func(current string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.IsDir() {
			return nil
		}
		if info, err := entry.Info(); err == nil && info.Mode().Perm()&0o700 != 0o700 {
			_ = os.Chmod(current, info.Mode().Perm()|0o700)
		}
		return nil
	})
	return os.RemoveAll(path)
}
