package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
)

type Version struct {
	ID          int64
	SkillID     int64
	Description string
	Revision    string
	Base        int64
	MaybeEdited bool
	CreatedAt   time.Time
}

type FileInfo struct {
	Path string
	Size int64
	Mode skillfile.Mode
}

func (t *Tx) AddVersion(ctx context.Context, skillID int64, version NewVersion) (int64, error) {
	var base *int64
	if version.Base != 0 {
		base = &version.Base
	}
	result, err := t.q.ExecContext(ctx, `INSERT INTO skill_versions(skill_id, source_state, revision, description, created_at, base_version_id, maybe_edited) VALUES (?, ?, ?, ?, ?, ?, ?)`, skillID, version.State, version.Revision, version.Description, formatTime(version.CreatedAt), base, version.MaybeEdited)
	if err != nil {
		return 0, fmt.Errorf("store skill version: %w", wrap(err))
	}
	versionID, err := result.LastInsertId()
	if err != nil {
		return 0, fmt.Errorf("read version id: %w", wrap(err))
	}
	for _, file := range version.Files {
		fingerprint := skillfile.Fingerprint(file.Content)
		if _, err := t.q.ExecContext(ctx, `INSERT OR IGNORE INTO blobs(fingerprint, content) VALUES (?, ?)`, fingerprint, file.Content); err != nil {
			return 0, fmt.Errorf("store %s: %w", file.Path, wrap(err))
		}
		if _, err := t.q.ExecContext(ctx, `INSERT INTO version_files(version_id, path, fingerprint, mode) VALUES (?, ?, ?, ?)`, versionID, file.Path, fingerprint, file.Mode); err != nil {
			return 0, fmt.Errorf("store %s metadata: %w", file.Path, wrap(err))
		}
	}
	if _, err := t.q.ExecContext(ctx, `UPDATE skills SET current_version_id = ? WHERE id = ?`, versionID, skillID); err != nil {
		return 0, fmt.Errorf("select current version: %w", wrap(err))
	}
	return versionID, nil
}

func (q queries) ListVersions(ctx context.Context, skillID int64) ([]Version, error) {
	rows, err := q.q.QueryContext(ctx, `SELECT id, description, revision, ifnull(base_version_id, 0), maybe_edited, created_at FROM skill_versions WHERE skill_id = ? ORDER BY id`, skillID)
	if err != nil {
		return nil, fmt.Errorf("list skill versions: %w", wrap(err))
	}
	defer rows.Close()
	var versions []Version
	for rows.Next() {
		var createdAt string
		version := Version{SkillID: skillID}
		if err := rows.Scan(&version.ID, &version.Description, &version.Revision, &version.Base, &version.MaybeEdited, &createdAt); err != nil {
			return nil, fmt.Errorf("read skill version: %w", wrap(err))
		}
		if version.CreatedAt, err = parseTime(createdAt); err != nil {
			return nil, fmt.Errorf("read skill version: %w", err)
		}
		versions = append(versions, version)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read skill versions: %w", wrap(err))
	}
	if len(versions) == 0 {
		return nil, fmt.Errorf("list skill versions: %w", ErrNotFound)
	}
	return versions, nil
}

func (q queries) GetVersion(ctx context.Context, id int64) (Version, error) {
	version := Version{ID: id}
	var createdAt string
	if err := q.q.QueryRowContext(ctx, `SELECT skill_id, description, revision, ifnull(base_version_id, 0), maybe_edited, created_at FROM skill_versions WHERE id = ?`, id).Scan(&version.SkillID, &version.Description, &version.Revision, &version.Base, &version.MaybeEdited, &createdAt); err != nil {
		return Version{}, fmt.Errorf("get skill version: %w", wrap(err))
	}
	var err error
	if version.CreatedAt, err = parseTime(createdAt); err != nil {
		return Version{}, fmt.Errorf("get skill version: %w", err)
	}
	return version, nil
}

func (q queries) ListVersionFiles(ctx context.Context, versionID int64) ([]FileInfo, error) {
	rows, err := q.q.QueryContext(ctx, `
		SELECT version_files.path, length(blobs.content), version_files.mode
		FROM skill_versions
		LEFT JOIN version_files ON version_files.version_id = skill_versions.id
		LEFT JOIN blobs ON blobs.fingerprint = version_files.fingerprint
		WHERE skill_versions.id = ?
		ORDER BY version_files.path
	`, versionID)
	if err != nil {
		return nil, fmt.Errorf("list version files: %w", wrap(err))
	}
	defer rows.Close()
	versionExists := false
	var files []FileInfo
	for rows.Next() {
		versionExists = true
		var path, mode sql.NullString
		var size sql.NullInt64
		if err := rows.Scan(&path, &size, &mode); err != nil {
			return nil, fmt.Errorf("read version file metadata: %w", wrap(err))
		}
		if path.Valid {
			files = append(files, FileInfo{Path: path.String, Size: size.Int64, Mode: skillfile.Mode(mode.String)})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list version files: %w", wrap(err))
	}
	if !versionExists {
		return nil, fmt.Errorf("list version files: %w", ErrNotFound)
	}
	return files, nil
}

func (q queries) GetVersionFile(ctx context.Context, versionID int64, path string) (skillfile.File, bool, error) {
	var fileExists bool
	var mode sql.NullString
	file := skillfile.File{Path: path}
	err := q.q.QueryRowContext(ctx, `
		SELECT version_files.path IS NOT NULL, blobs.content, version_files.mode
		FROM skill_versions
		LEFT JOIN version_files ON version_files.version_id = skill_versions.id AND version_files.path = ?
		LEFT JOIN blobs ON blobs.fingerprint = version_files.fingerprint
		WHERE skill_versions.id = ?
	`, path, versionID).Scan(&fileExists, &file.Content, &mode)
	if err != nil {
		return skillfile.File{}, false, fmt.Errorf("get version file: %w", wrap(err))
	}
	if !fileExists {
		return skillfile.File{}, false, nil
	}
	file.Mode = skillfile.Mode(mode.String)
	return file, true, nil
}

func (q queries) VersionDigests(ctx context.Context, versionID int64) (map[string]skillfile.Digest, error) {
	rows, err := q.q.QueryContext(ctx, `
		SELECT version_files.path, version_files.fingerprint, version_files.mode
		FROM skill_versions
		LEFT JOIN version_files ON version_files.version_id = skill_versions.id
		WHERE skill_versions.id = ?
	`, versionID)
	if err != nil {
		return nil, fmt.Errorf("list version fingerprints: %w", wrap(err))
	}
	defer rows.Close()
	versionExists := false
	files := make(map[string]skillfile.Digest)
	for rows.Next() {
		versionExists = true
		var path, fingerprint, mode sql.NullString
		if err := rows.Scan(&path, &fingerprint, &mode); err != nil {
			return nil, fmt.Errorf("read version fingerprint: %w", wrap(err))
		}
		if path.Valid {
			files[path.String] = skillfile.Digest{Fingerprint: fingerprint.String, Mode: skillfile.Mode(mode.String)}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read version fingerprints: %w", wrap(err))
	}
	if !versionExists {
		return nil, fmt.Errorf("list version fingerprints: %w", ErrNotFound)
	}
	return files, nil
}

func (q queries) VersionFiles(ctx context.Context, versionID int64) ([]skillfile.File, error) {
	return q.versionFiles(ctx, versionID, "get version files", "")
}

type VersionMatch struct {
	VersionID int64
	SkillID   int64
	SkillName string
	SourceID  int64
	IsCurrent bool
}

func (q queries) VersionsWithFile(ctx context.Context, path, fingerprint string) ([]VersionMatch, error) {
	rows, err := q.q.QueryContext(ctx, `
		SELECT skill_versions.id, skill_versions.skill_id, skills.name, ifnull(skills.source_id, 0), skill_versions.id = skills.current_version_id
		FROM version_files
		JOIN skill_versions ON skill_versions.id = version_files.version_id
		JOIN skills ON skills.id = skill_versions.skill_id
		WHERE version_files.path = ? AND version_files.fingerprint = ?
		ORDER BY skill_versions.id = skills.current_version_id DESC, skill_versions.id DESC
	`, path, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("find versions: %w", wrap(err))
	}
	defer rows.Close()
	var matches []VersionMatch
	for rows.Next() {
		var match VersionMatch
		if err := rows.Scan(&match.VersionID, &match.SkillID, &match.SkillName, &match.SourceID, &match.IsCurrent); err != nil {
			return nil, fmt.Errorf("read version: %w", wrap(err))
		}
		matches = append(matches, match)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read versions: %w", wrap(err))
	}
	return matches, nil
}

func (q queries) ManifestFingerprints(ctx context.Context) (map[string]bool, error) {
	rows, err := q.q.QueryContext(ctx, `SELECT DISTINCT fingerprint FROM version_files WHERE path = 'SKILL.md'`)
	if err != nil {
		return nil, fmt.Errorf("list manifest fingerprints: %w", wrap(err))
	}
	defer rows.Close()
	fingerprints := map[string]bool{}
	for rows.Next() {
		var fingerprint string
		if err := rows.Scan(&fingerprint); err != nil {
			return nil, fmt.Errorf("read manifest fingerprint: %w", wrap(err))
		}
		fingerprints[fingerprint] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list manifest fingerprints: %w", wrap(err))
	}
	return fingerprints, nil
}

func (q queries) MarkdownFiles(ctx context.Context, versionID int64) ([]skillfile.File, error) {
	return q.versionFiles(ctx, versionID, "get markdown files", `AND (lower(version_files.path) LIKE '%.md' OR lower(version_files.path) LIKE '%.markdown')`)
}

func (q queries) FileTranslations(ctx context.Context, fingerprint string) (map[string]string, error) {
	rows, err := q.q.QueryContext(ctx, `SELECT language, translation FROM file_translations WHERE fingerprint = ?`, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("list file translations: %w", wrap(err))
	}
	defer rows.Close()
	var translations map[string]string
	for rows.Next() {
		var language, translation string
		if err := rows.Scan(&language, &translation); err != nil {
			return nil, fmt.Errorf("list file translations: %w", wrap(err))
		}
		if translations == nil {
			translations = map[string]string{}
		}
		translations[language] = translation
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list file translations: %w", wrap(err))
	}
	return translations, nil
}

func (q queries) SetFileTranslation(ctx context.Context, fingerprint, language, translation string, at time.Time) error {
	result, err := q.q.ExecContext(ctx, `
		INSERT INTO file_translations(fingerprint, language, translation, translated_at)
		SELECT fingerprint, ?, ?, ? FROM blobs WHERE fingerprint = ?
		ON CONFLICT(fingerprint, language) DO UPDATE SET translation = excluded.translation, translated_at = excluded.translated_at
	`, language, translation, formatTime(at), fingerprint)
	if err != nil {
		return fmt.Errorf("set file translation: %w", wrap(err))
	}
	if n, err := result.RowsAffected(); err != nil || n == 0 {
		return fmt.Errorf("set file translation: %w", errors.Join(ErrNotFound, err))
	}
	return nil
}
