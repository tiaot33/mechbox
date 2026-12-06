package library

import (
	"context"

	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
	"github.com/tiaot33/mechbox/internal/library/internal/source/discovery"
	"github.com/tiaot33/mechbox/internal/library/internal/store"
)

type identityReader interface {
	VersionsWithFile(ctx context.Context, path, fingerprint string) ([]store.VersionMatch, error)
	VersionDigests(ctx context.Context, versionID int64) (map[string]skillfile.Digest, error)
}

type adoptableReader interface {
	identityReader
	SourcelessSkills(ctx context.Context) (map[int64]string, error)
}

type skillIdentity struct {
	skillID        SkillID
	versionID      VersionID
	isCurrent      bool
	sourceLatestOf SkillID
}

type ingestRequest struct {
	sourceID int64
	name     string
	base     *store.NewVersion
	version  store.NewVersion
	revision string
	state    string
}

type ingestResult struct {
	skillID   int64
	versionID int64
	adopted   bool
}

func resolveSkillIdentity(ctx context.Context, reader identityReader, disk diskFiles, latests []store.SourceLatest) (skillIdentity, error) {
	if manifest, ok := disk.digests["SKILL.md"]; ok {
		matches, err := reader.VersionsWithFile(ctx, "SKILL.md", manifest.Fingerprint)
		if err != nil {
			return skillIdentity{}, err
		}
		for _, match := range matches {
			version, err := reader.VersionDigests(ctx, match.VersionID)
			if err != nil {
				return skillIdentity{}, err
			}
			if disk.same(version) {
				return skillIdentity{
					skillID:   SkillID(match.SkillID),
					versionID: VersionID(match.VersionID),
					isCurrent: match.IsCurrent,
				}, nil
			}
		}
	}
	if len(latests) > 0 {
		sum := skillfile.Sum(disk.files)
		for _, latest := range latests {
			if latest.Content == sum {
				return skillIdentity{sourceLatestOf: SkillID(latest.SkillID)}, nil
			}
		}
	}
	return skillIdentity{}, nil
}

func adoptableCandidateNames(ctx context.Context, reader adoptableReader, candidates []discovery.Candidate, fetched map[string]int64) ([]string, error) {
	var sourcelessNames map[string]bool
	var names []string
	for _, c := range candidates {
		if fetched[c.Name] != 0 {
			continue
		}
		if len(c.SkillMD) > 0 {
			matches, err := reader.VersionsWithFile(ctx, "SKILL.md", skillfile.Fingerprint(c.SkillMD))
			if err != nil {
				return nil, err
			}
			for _, match := range matches {
				if match.SourceID == 0 && match.SkillName == c.Name {
					names = append(names, c.Name)
					break
				}
			}
			continue
		}
		if sourcelessNames == nil {
			sourceless, err := reader.SourcelessSkills(ctx)
			if err != nil {
				return nil, err
			}
			sourcelessNames = make(map[string]bool, len(sourceless))
			for _, existing := range sourceless {
				sourcelessNames[existing] = true
			}
		}
		if sourcelessNames[c.Name] {
			names = append(names, c.Name)
		}
	}
	return names, nil
}

func matchAdoptableSkill(ctx context.Context, reader identityReader, name string, disk diskFiles) (skillIdentity, error) {
	manifest, ok := disk.digests["SKILL.md"]
	if !ok {
		return skillIdentity{}, nil
	}
	matches, err := reader.VersionsWithFile(ctx, "SKILL.md", manifest.Fingerprint)
	if err != nil {
		return skillIdentity{}, err
	}
	for _, match := range matches {
		if match.SourceID != 0 || match.SkillName != name {
			continue
		}
		version, err := reader.VersionDigests(ctx, match.VersionID)
		if err != nil {
			return skillIdentity{}, err
		}
		if disk.same(version) {
			return skillIdentity{
				skillID:   SkillID(match.SkillID),
				versionID: VersionID(match.VersionID),
				isCurrent: match.IsCurrent,
			}, nil
		}
	}
	return skillIdentity{}, nil
}

func ingestSkill(ctx context.Context, tx *store.Tx, req ingestRequest) (ingestResult, error) {
	if req.sourceID != 0 && req.base == nil {
		disk := diskFiles{files: req.version.Files, digests: skillfile.Digests(req.version.Files)}
		matched, err := matchAdoptableSkill(ctx, tx, req.name, disk)
		if err != nil {
			return ingestResult{}, err
		}
		if matched.skillID != 0 {
			existing, err := tx.GetSkill(ctx, int64(matched.skillID))
			if err != nil {
				return ingestResult{}, err
			}
			if err := tx.AttachSource(ctx, int64(matched.skillID), req.sourceID); err != nil {
				return ingestResult{}, err
			}
			if matched.isCurrent {
				if err := tx.MarkSourceVersion(ctx, int64(matched.skillID), req.state, req.revision); err != nil {
					return ingestResult{}, err
				}
			} else if current, err := tx.GetCurrent(ctx, int64(matched.skillID)); err != nil {
				return ingestResult{}, err
			} else if current.Base == 0 {
				if err := tx.MarkMaybeEdited(ctx, int64(matched.skillID)); err != nil {
					return ingestResult{}, err
				}
			}
			return ingestResult{skillID: int64(matched.skillID), versionID: existing.VersionID, adopted: true}, nil
		}
	}
	if req.base != nil {
		id, baseVersionID, err := tx.InsertSkill(ctx, req.sourceID, req.name, *req.base)
		if err != nil {
			return ingestResult{}, err
		}
		version := req.version
		version.Base = baseVersionID
		versionID, err := tx.AddVersion(ctx, id, version)
		if err != nil {
			return ingestResult{}, err
		}
		return ingestResult{skillID: id, versionID: versionID}, nil
	}
	id, versionID, err := tx.InsertSkill(ctx, req.sourceID, req.name, req.version)
	if err != nil {
		return ingestResult{}, err
	}
	return ingestResult{skillID: id, versionID: versionID}, nil
}

func (l *Library) verifyScopeBind(ctx context.Context, operation string, skillID SkillID, folders []unmanagedFolder, explicitAdopt bool) error {
	target, err := l.store.GetSkill(ctx, int64(skillID))
	if err != nil {
		return err
	}
	for _, folder := range folders {
		if explicitAdopt && folder.parsed.Name != target.Name {
			return preconditionError(operation, "the folder skill name does not match the target skill", ErrorDetails{Path: folder.path, SkillID: skillID, Name: target.Name})
		}
		place, err := l.installedAt(ctx, skillID, folder.target)
		if err != nil {
			return err
		}
		if place.installed() {
			if place.target.relative != folder.target.relative {
				return preconditionError(operation, "the agent already has this skill in another directory", ErrorDetails{Path: folder.path, SkillID: skillID})
			}
			if explicitAdopt {
				return preconditionError(operation, "the agent already has this skill in this scope", ErrorDetails{Path: folder.path, SkillID: skillID})
			}
		}
	}
	return nil
}

func sameSkillIdentity(first, second scopeFolder) bool {
	return first.identity() != 0 && first.identity() == second.identity()
}
