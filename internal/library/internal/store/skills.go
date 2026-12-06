package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/tiaot33/mechbox/internal/library/internal/agentsettings"
	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
)

type Source struct {
	ID      int64
	Type    string
	Locator []byte
}

type Skill struct {
	ID            int64
	Name          string
	Description   string
	Source        Source
	VersionID     int64
	Revision      string
	FetchedAt     time.Time
	UpdatedAt     time.Time
	CheckedAt     time.Time
	CheckStatus   string
	CheckFailed   bool
	CheckRevision string
	RenamedTo     string
	Skipped       bool
	KeptDeleted   bool
	Edited        bool
	Note          string
	Translations  map[string]string
	SkillMD       []byte
	CodexMetadata []byte
}

type Current struct {
	VersionID   int64
	State       string
	Revision    string
	CheckSerial int64
	Base        int64
	MaybeEdited bool
	Files       []skillfile.File
}

type Origin struct {
	State string
	Files []skillfile.File
}

type NewVersion struct {
	Description string
	Files       []skillfile.File
	State       string
	Revision    string
	Base        int64
	MaybeEdited bool
	CreatedAt   time.Time
}

const skillQuery = `
	SELECT skills.id, skills.name, current_version.description,
		ifnull(sources.id, 0), ifnull(sources.type, ''), ifnull(sources.locator, ''), current_version.id, current_version.revision,
		first_version.created_at, CASE WHEN current_version.created_at = first_version.created_at THEN '' ELSE current_version.created_at END,
		skills.update_checked_at, skills.update_check_status, skills.update_check_failed, skills.update_check_revision, skills.update_check_renamed_to,
		skills.update_check_content != '' AND EXISTS (
			SELECT 1 FROM skipped_changes WHERE skipped_changes.skill_id = skills.id AND skipped_changes.content = skills.update_check_content
		),
		skills.kept_serial > 0,
		current_version.base_version_id IS NOT NULL OR current_version.maybe_edited,
		skills.note,
		(
			SELECT json_group_object(language, translation) FROM description_translations
			WHERE description_translations.skill_id = skills.id AND description_translations.description = current_version.description
		),
		ifnull((
			SELECT blobs.content FROM version_files JOIN blobs ON blobs.fingerprint = version_files.fingerprint
			WHERE version_files.version_id = current_version.id AND lower(version_files.path) = 'skill.md'
			ORDER BY version_files.path != 'SKILL.md' LIMIT 1
		), x''),
		ifnull((
			SELECT blobs.content FROM version_files JOIN blobs ON blobs.fingerprint = version_files.fingerprint
			WHERE version_files.version_id = current_version.id AND version_files.path = '` + agentsettings.CodexFile + `'
		), x'')
	FROM skills
	LEFT JOIN sources ON sources.id = skills.source_id
	JOIN skill_versions AS current_version ON current_version.id = skills.current_version_id
	JOIN skill_versions AS first_version ON first_version.id = (
		SELECT id FROM skill_versions WHERE skill_id = skills.id ORDER BY id LIMIT 1
	)
`

func (q queries) GetSkill(ctx context.Context, id int64) (Skill, error) {
	skill, err := scanSkill(q.q.QueryRowContext(ctx, skillQuery+`WHERE skills.id = ?`, id))
	if err != nil {
		return Skill{}, fmt.Errorf("get skill: %w", wrap(err))
	}
	return skill, nil
}

func (q queries) ListSkills(ctx context.Context) ([]Skill, error) {
	return q.listSkills(ctx, "list skills", `ORDER BY skills.name, skills.id`)
}

func (q queries) ListGroupSkills(ctx context.Context, groupID int64) ([]Skill, error) {
	return q.listSkills(ctx, "list group skills", `JOIN skill_groups ON skill_groups.skill_id = skills.id WHERE skill_groups.group_id = ? ORDER BY skills.id`, groupID)
}

func (q queries) ListCollectionSkills(ctx context.Context, sourceID int64) ([]Skill, error) {
	return q.listSkills(ctx, "list collection skills", `WHERE skills.source_id = ? ORDER BY skills.id`, sourceID)
}

func (q queries) GetCollectionSource(ctx context.Context, sourceID int64) (Source, error) {
	source := Source{ID: sourceID}
	if err := q.q.QueryRowContext(ctx, `
		SELECT type, locator FROM sources
		WHERE id = ? AND EXISTS (SELECT 1 FROM skills WHERE skills.source_id = sources.id)
	`, sourceID).Scan(&source.Type, &source.Locator); err != nil {
		return Source{}, fmt.Errorf("get collection source: %w", wrap(err))
	}
	return source, nil
}

func (q queries) listSkills(ctx context.Context, operation, clause string, args ...any) ([]Skill, error) {
	rows, err := q.q.QueryContext(ctx, skillQuery+clause, args...)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", operation, wrap(err))
	}
	defer rows.Close()
	var skills []Skill
	for rows.Next() {
		skill, err := scanSkill(rows)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", operation, wrap(err))
		}
		skills = append(skills, skill)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("%s: %w", operation, wrap(err))
	}
	return skills, nil
}

func scanSkill(row interface{ Scan(...any) error }) (Skill, error) {
	var skill Skill
	var fetchedAt, updatedAt, checkedAt, translations string
	err := row.Scan(&skill.ID, &skill.Name, &skill.Description, &skill.Source.ID, &skill.Source.Type, &skill.Source.Locator, &skill.VersionID, &skill.Revision, &fetchedAt, &updatedAt, &checkedAt, &skill.CheckStatus, &skill.CheckFailed, &skill.CheckRevision, &skill.RenamedTo, &skill.Skipped, &skill.KeptDeleted, &skill.Edited, &skill.Note, &translations, &skill.SkillMD, &skill.CodexMetadata)
	if err != nil {
		return Skill{}, err
	}
	if err := json.Unmarshal([]byte(translations), &skill.Translations); err != nil {
		return Skill{}, fmt.Errorf("decode description translations: %w", err)
	}
	if len(skill.Translations) == 0 {
		skill.Translations = nil
	}
	if skill.FetchedAt, err = parseTime(fetchedAt); err != nil {
		return Skill{}, fmt.Errorf("decode fetched at: %w", err)
	}
	if skill.UpdatedAt, err = parseTime(updatedAt); err != nil {
		return Skill{}, fmt.Errorf("decode updated at: %w", err)
	}
	if skill.CheckStatus != "" || skill.CheckFailed {
		if skill.CheckedAt, err = parseTime(checkedAt); err != nil {
			return Skill{}, fmt.Errorf("decode update checked at: %w", err)
		}
	}
	return skill, nil
}

func (q queries) GetCurrent(ctx context.Context, skillID int64) (Current, error) {
	var current Current
	if err := q.q.QueryRowContext(ctx, `
		SELECT skill_versions.id, skill_versions.source_state, skill_versions.revision, skills.update_check_serial, ifnull(skill_versions.base_version_id, 0), skill_versions.maybe_edited
		FROM skills
		JOIN skill_versions ON skill_versions.id = skills.current_version_id
		WHERE skills.id = ?
	`, skillID).Scan(&current.VersionID, &current.State, &current.Revision, &current.CheckSerial, &current.Base, &current.MaybeEdited); err != nil {
		return Current{}, fmt.Errorf("get skill version: %w", wrap(err))
	}
	var err error
	if current.Files, err = q.versionFiles(ctx, current.VersionID, "get skill files", ""); err != nil {
		return Current{}, err
	}
	return current, nil
}

func (q queries) Origin(ctx context.Context, versionID int64) (Origin, error) {
	var origin Origin
	var id int64
	if err := q.q.QueryRowContext(ctx, `
		WITH RECURSIVE chain(id, base) AS (
			SELECT id, base_version_id FROM skill_versions WHERE id = ?
			UNION ALL
			SELECT skill_versions.id, skill_versions.base_version_id FROM skill_versions JOIN chain ON skill_versions.id = chain.base
		)
		SELECT skill_versions.id, skill_versions.source_state
		FROM chain
		JOIN skill_versions ON skill_versions.id = chain.id
		WHERE chain.base IS NULL
	`, versionID).Scan(&id, &origin.State); err != nil {
		return Origin{}, fmt.Errorf("get origin version: %w", wrap(err))
	}
	var err error
	if origin.Files, err = q.versionFiles(ctx, id, "get origin files", ""); err != nil {
		return Origin{}, err
	}
	return origin, nil
}

func (q queries) versionFiles(ctx context.Context, versionID int64, operation string, filter string) ([]skillfile.File, error) {
	rows, err := q.q.QueryContext(ctx, `
		SELECT version_files.path, blobs.content, version_files.mode
		FROM version_files
		JOIN blobs ON blobs.fingerprint = version_files.fingerprint
		WHERE version_files.version_id = ? `+filter+`
		ORDER BY version_files.path
	`, versionID)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", operation, wrap(err))
	}
	defer rows.Close()
	var files []skillfile.File
	for rows.Next() {
		var file skillfile.File
		if err := rows.Scan(&file.Path, &file.Content, &file.Mode); err != nil {
			return nil, fmt.Errorf("%s: %w", operation, wrap(err))
		}
		files = append(files, file)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("%s: %w", operation, wrap(err))
	}
	return files, nil
}

func (q queries) RequireSkill(ctx context.Context, id int64) error {
	var exists int
	if err := q.q.QueryRowContext(ctx, `SELECT 1 FROM skills WHERE id = ?`, id).Scan(&exists); err != nil {
		return fmt.Errorf("get skill: %w", wrap(err))
	}
	return nil
}

type SourceLatest struct {
	SkillID   int64
	VersionID int64
	Name      string
	Content   string
}

func (q queries) SourceLatests(ctx context.Context) ([]SourceLatest, error) {
	rows, err := q.q.QueryContext(ctx, `SELECT id, current_version_id, name, update_check_content FROM skills WHERE update_check_status = 'available' AND update_check_content != '' AND NOT update_check_failed ORDER BY id`)
	if err != nil {
		return nil, fmt.Errorf("list source latest contents: %w", wrap(err))
	}
	defer rows.Close()
	var latests []SourceLatest
	for rows.Next() {
		var latest SourceLatest
		if err := rows.Scan(&latest.SkillID, &latest.VersionID, &latest.Name, &latest.Content); err != nil {
			return nil, fmt.Errorf("read source latest content: %w", wrap(err))
		}
		latests = append(latests, latest)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list source latest contents: %w", wrap(err))
	}
	return latests, nil
}

func (q queries) FollowedSource(ctx context.Context, sourceType string, locator []byte) (int64, error) {
	var id int64
	if err := q.q.QueryRowContext(ctx, `
		SELECT coalesce((SELECT id FROM sources WHERE type = ? AND locator = ? AND EXISTS (SELECT 1 FROM skills WHERE skills.source_id = sources.id)), 0)
	`, sourceType, locator).Scan(&id); err != nil {
		return 0, fmt.Errorf("find source: %w", wrap(err))
	}
	return id, nil
}

func (t *Tx) UpsertSource(ctx context.Context, source Source) (int64, error) {
	if _, err := t.q.ExecContext(ctx, `
		INSERT INTO sources(type, locator) VALUES (?, ?)
		ON CONFLICT(type, locator) DO NOTHING
	`, source.Type, source.Locator); err != nil {
		return 0, fmt.Errorf("store source: %w", wrap(err))
	}
	var sourceID int64
	if err := t.q.QueryRowContext(ctx, `SELECT id FROM sources WHERE type = ? AND locator = ?`, source.Type, source.Locator).Scan(&sourceID); err != nil {
		return 0, fmt.Errorf("read source: %w", wrap(err))
	}
	return sourceID, nil
}

func (t *Tx) FindSkill(ctx context.Context, sourceID int64, name string) (int64, error) {
	var id int64
	err := t.q.QueryRowContext(ctx, `SELECT id FROM skills WHERE source_id = ? AND name = ?`, sourceID, name).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("find skill: %w", wrap(err))
	}
	return id, nil
}

func (t *Tx) InsertSkill(ctx context.Context, sourceID int64, name string, version NewVersion) (skillID, versionID int64, err error) {
	result, err := t.q.ExecContext(ctx, `INSERT INTO skills(source_id, name) VALUES (nullif(?, 0), ?)`, sourceID, name)
	if err != nil {
		return 0, 0, fmt.Errorf("store skill: %w", wrap(err))
	}
	if skillID, err = result.LastInsertId(); err != nil {
		return 0, 0, fmt.Errorf("read skill id: %w", wrap(err))
	}
	if versionID, err = t.AddVersion(ctx, skillID, version); err != nil {
		return 0, 0, err
	}
	return skillID, versionID, nil
}

func (t *Tx) RemoveSkill(ctx context.Context, id int64) error {
	statements := []string{
		`DELETE FROM skill_scopes WHERE skill_id = ?`,
		`DELETE FROM skill_groups WHERE skill_id = ?`,
		`DELETE FROM skipped_changes WHERE skill_id = ?`,
		`DELETE FROM rejected_renames WHERE skill_id = ?`,
		`DELETE FROM rolled_back_renames WHERE skill_id = ?`,
		`DELETE FROM description_translations WHERE skill_id = ?`,
		`DELETE FROM mention_judgments WHERE version_id IN (SELECT id FROM skill_versions WHERE skill_id = ?)`,
		`UPDATE skills SET current_version_id = NULL WHERE id = ?`,
		`DELETE FROM version_files WHERE version_id IN (SELECT id FROM skill_versions WHERE skill_id = ?)`,
		`DELETE FROM skill_versions WHERE skill_id = ?`,
		`DELETE FROM skills WHERE id = ?`,
	}
	for _, statement := range statements {
		if _, err := t.q.ExecContext(ctx, statement, id); err != nil {
			return fmt.Errorf("remove skill: %w", wrap(err))
		}
	}
	return nil
}

func (t *Tx) CurrentVersionID(ctx context.Context, skillID int64) (int64, error) {
	var current sql.NullInt64
	if err := t.q.QueryRowContext(ctx, `SELECT current_version_id FROM skills WHERE id = ?`, skillID).Scan(&current); err != nil {
		return 0, fmt.Errorf("verify skill version: %w", wrap(err))
	}
	return current.Int64, nil
}

func (q queries) SourcelessSkills(ctx context.Context) (map[int64]string, error) {
	rows, err := q.q.QueryContext(ctx, `SELECT id, name FROM skills WHERE source_id IS NULL`)
	if err != nil {
		return nil, fmt.Errorf("list sourceless skills: %w", wrap(err))
	}
	defer rows.Close()
	names := map[int64]string{}
	for rows.Next() {
		var id int64
		var name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, fmt.Errorf("list sourceless skills: %w", wrap(err))
		}
		names[id] = name
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list sourceless skills: %w", wrap(err))
	}
	return names, nil
}

func (t *Tx) AttachSource(ctx context.Context, skillID, sourceID int64) error {
	if _, err := t.q.ExecContext(ctx, `
		UPDATE skills SET source_id = ?,
			update_checked_at = '', update_check_status = '', update_check_failed = 0,
			update_check_revision = '', update_check_content = '', update_check_renamed_to = '',
			kept_serial = 0
		WHERE id = ?
	`, sourceID, skillID); err != nil {
		return fmt.Errorf("attach source: %w", wrap(err))
	}
	if _, err := t.q.ExecContext(ctx, `DELETE FROM skipped_changes WHERE skill_id = ?`, skillID); err != nil {
		return fmt.Errorf("attach source: %w", wrap(err))
	}
	if _, err := t.q.ExecContext(ctx, `DELETE FROM rejected_renames WHERE skill_id = ?`, skillID); err != nil {
		return fmt.Errorf("attach source: %w", wrap(err))
	}
	return t.ForgetRenames(ctx, skillID)
}

func (t *Tx) MarkSourceVersion(ctx context.Context, skillID int64, state, revision string) error {
	if _, err := t.q.ExecContext(ctx, `
		UPDATE skill_versions SET source_state = ?, revision = ?, maybe_edited = 0, base_version_id = NULL
		WHERE id = (SELECT current_version_id FROM skills WHERE id = ?)
	`, state, revision, skillID); err != nil {
		return fmt.Errorf("mark current version: %w", wrap(err))
	}
	return nil
}

func (t *Tx) MarkMaybeEdited(ctx context.Context, skillID int64) error {
	if _, err := t.q.ExecContext(ctx, `
		UPDATE skill_versions SET maybe_edited = 1
		WHERE id = (SELECT current_version_id FROM skills WHERE id = ?)
	`, skillID); err != nil {
		return fmt.Errorf("mark current version: %w", wrap(err))
	}
	return nil
}

func (t *Tx) ResetSourceVersion(ctx context.Context, skillID int64) error {
	if _, err := t.q.ExecContext(ctx, `
		UPDATE skill_versions SET source_state = '', revision = '', base_version_id = NULL, maybe_edited = 1
		WHERE id = (SELECT current_version_id FROM skills WHERE id = ?)
	`, skillID); err != nil {
		return fmt.Errorf("reset current version source: %w", wrap(err))
	}
	return nil
}

func (t *Tx) ConfirmVersion(ctx context.Context, skillID int64, state, revision string) error {
	if _, err := t.q.ExecContext(ctx, `
		UPDATE skill_versions SET source_state = ?, revision = ?, maybe_edited = 0
		WHERE id = (SELECT current_version_id FROM skills WHERE id = ?)
	`, state, revision, skillID); err != nil {
		return fmt.Errorf("confirm current version: %w", wrap(err))
	}
	return nil
}

func (t *Tx) UpdateCheck(ctx context.Context, skillID int64) (UpdateCheck, error) {
	var check UpdateCheck
	var checkedAt string
	if err := t.q.QueryRowContext(ctx, `SELECT update_checked_at, update_check_status, update_check_revision, update_check_content, update_check_renamed_to, update_check_failed FROM skills WHERE id = ?`, skillID).Scan(&checkedAt, &check.Status, &check.Revision, &check.Content, &check.Renamed, &check.Failed); err != nil {
		return UpdateCheck{}, fmt.Errorf("read update check: %w", wrap(err))
	}
	var err error
	if check.At, err = parseTime(checkedAt); err != nil {
		return UpdateCheck{}, fmt.Errorf("decode update checked at: %w", err)
	}
	return check, nil
}

type UpdateCheck struct {
	At       time.Time
	Status   string
	Revision string
	Content  string
	Renamed  string
	Found    bool
	Failed   bool
}

func (t *Tx) SaveUpdateCheck(ctx context.Context, skillID int64, check UpdateCheck) error {
	_, err := t.writeUpdateCheck(ctx, skillID, check, math.MaxInt64, ``)
	return err
}

func (t *Tx) ConcludeCheck(ctx context.Context, skillID, versionID, serial int64, check UpdateCheck) (bool, error) {
	return t.writeUpdateCheck(ctx, skillID, check, serial, ` AND current_version_id = ? AND (update_check_serial = ? OR update_check_failed)`, versionID, serial)
}

func (t *Tx) writeUpdateCheck(ctx context.Context, skillID int64, check UpdateCheck, keptUntil int64, condition string, args ...any) (bool, error) {
	columns := `update_check_failed = 1`
	values := []any{formatTime(check.At)}
	if !check.Failed {
		columns = `update_check_failed = 0, update_check_status = ?, update_check_revision = ?, update_check_content = ?, update_check_renamed_to = ?,
			kept_serial = CASE WHEN ? AND kept_serial <= ? THEN 0 ELSE kept_serial END`
		values = append(values, check.Status, check.Revision, check.Content, check.Renamed, check.Found, keptUntil)
	}
	values = append(append(values, skillID), args...)
	result, err := t.q.ExecContext(ctx, `
		UPDATE skills SET update_checked_at = ?, `+columns+`, update_check_serial = update_check_serial + 1
		WHERE id = ?`+condition, values...)
	if err != nil {
		return false, fmt.Errorf("save update check: %w", wrap(err))
	}
	written, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("save update check: %w", wrap(err))
	}
	return written > 0, nil
}

func (t *Tx) KeepDeleted(ctx context.Context, skillID int64) error {
	result, err := t.q.ExecContext(ctx, `UPDATE skills SET kept_serial = update_check_serial + 1, update_check_serial = update_check_serial + 1 WHERE id = ?`, skillID)
	if err != nil {
		return fmt.Errorf("keep deleted skill: %w", wrap(err))
	}
	if changed, err := result.RowsAffected(); err != nil {
		return fmt.Errorf("keep deleted skill: %w", wrap(err))
	} else if changed == 0 {
		return fmt.Errorf("keep deleted skill: %w", ErrNotFound)
	}
	return nil
}

func (t *Tx) RejectRename(ctx context.Context, skillID int64, name, content string) error {
	if _, err := t.q.ExecContext(ctx, `INSERT INTO rejected_renames(skill_id, name, content) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`, skillID, name, content); err != nil {
		return fmt.Errorf("reject rename: %w", wrap(err))
	}
	if _, err := t.q.ExecContext(ctx, `UPDATE skills SET update_check_renamed_to = '', update_check_serial = update_check_serial + 1 WHERE id = ? AND update_check_renamed_to = ?`, skillID, name); err != nil {
		return fmt.Errorf("reject rename: %w", wrap(err))
	}
	if _, err := t.q.ExecContext(ctx, `DELETE FROM rolled_back_renames WHERE skill_id = ? AND name = ?`, skillID, name); err != nil {
		return fmt.Errorf("reject rename: %w", wrap(err))
	}
	return nil
}

func (t *Tx) RememberRename(ctx context.Context, skillID int64, name string) error {
	if _, err := t.q.ExecContext(ctx, `INSERT INTO rolled_back_renames(skill_id, name) VALUES (?, ?) ON CONFLICT(skill_id) DO NOTHING`, skillID, name); err != nil {
		return fmt.Errorf("remember rolled back rename: %w", wrap(err))
	}
	return nil
}

func (t *Tx) ForgetRename(ctx context.Context, id int64) error {
	if _, err := t.q.ExecContext(ctx, `DELETE FROM rolled_back_renames WHERE id = ?`, id); err != nil {
		return fmt.Errorf("forget rolled back rename: %w", wrap(err))
	}
	return nil
}

func (t *Tx) ForgetRenames(ctx context.Context, skillID int64) error {
	if _, err := t.q.ExecContext(ctx, `DELETE FROM rolled_back_renames WHERE skill_id = ?`, skillID); err != nil {
		return fmt.Errorf("forget rolled back rename: %w", wrap(err))
	}
	return nil
}

type RolledBackRename struct {
	ID   int64
	Name string
}

func (q queries) RolledBackRename(ctx context.Context, skillID int64) (RolledBackRename, error) {
	var link RolledBackRename
	err := q.q.QueryRowContext(ctx, `SELECT id, name FROM rolled_back_renames WHERE skill_id = ?`, skillID).Scan(&link.ID, &link.Name)
	if errors.Is(err, sql.ErrNoRows) {
		return RolledBackRename{}, nil
	}
	if err != nil {
		return RolledBackRename{}, fmt.Errorf("read rolled back rename: %w", wrap(err))
	}
	return link, nil
}

func (q queries) RejectedRenames(ctx context.Context, skillID int64) (map[string][]string, error) {
	rows, err := q.q.QueryContext(ctx, `SELECT name, content FROM rejected_renames WHERE skill_id = ?`, skillID)
	if err != nil {
		return nil, fmt.Errorf("list rejected renames: %w", wrap(err))
	}
	defer rows.Close()
	rejected := map[string][]string{}
	for rows.Next() {
		var name, content string
		if err := rows.Scan(&name, &content); err != nil {
			return nil, fmt.Errorf("read rejected rename: %w", wrap(err))
		}
		rejected[name] = append(rejected[name], content)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list rejected renames: %w", wrap(err))
	}
	return rejected, nil
}

func (q queries) SetSkillNote(ctx context.Context, skillID int64, note string) error {
	result, err := q.q.ExecContext(ctx, `UPDATE skills SET note = ? WHERE id = ?`, note, skillID)
	if err != nil {
		return fmt.Errorf("set skill note: %w", wrap(err))
	}
	if n, err := result.RowsAffected(); err != nil || n == 0 {
		return fmt.Errorf("set skill note: %w", errors.Join(ErrNotFound, err))
	}
	return nil
}

func (q queries) SetTranslation(ctx context.Context, skillID int64, language, description, translation string, at time.Time) error {
	result, err := q.q.ExecContext(ctx, `
		INSERT INTO description_translations(skill_id, language, description, translation, translated_at)
		SELECT id, ?, ?, ?, ? FROM skills WHERE id = ?
		ON CONFLICT(skill_id, language) DO UPDATE SET
			description = excluded.description, translation = excluded.translation, translated_at = excluded.translated_at
	`, language, description, translation, formatTime(at), skillID)
	if err != nil {
		return fmt.Errorf("set description translation: %w", wrap(err))
	}
	if n, err := result.RowsAffected(); err != nil || n == 0 {
		return fmt.Errorf("set description translation: %w", errors.Join(ErrNotFound, err))
	}
	return nil
}
