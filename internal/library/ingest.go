package library

import (
	"context"

	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
	"github.com/tiaot33/mechbox/internal/library/internal/store"
)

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

func ingestSkill(ctx context.Context, tx *store.Tx, req ingestRequest) (ingestResult, error) {
	if req.sourceID != 0 {
		matchFiles := req.version.Files
		if req.base != nil {
			matchFiles = req.base.Files
		}
		disk := diskFiles{files: matchFiles, digests: skillfile.Digests(matchFiles)}
		matchedID, matchedVersionID, err := matchingSkill(ctx, tx, disk)
		if err != nil {
			return ingestResult{}, err
		}
		if matchedID != 0 {
			existing, err := tx.GetSkill(ctx, matchedID)
			if err != nil {
				return ingestResult{}, err
			}
			if existing.Source.ID == 0 && existing.Name == req.name {
				if err := tx.AttachSource(ctx, matchedID, req.sourceID); err != nil {
					return ingestResult{}, err
				}
				if matchedVersionID == existing.VersionID && req.base == nil {
					if err := tx.MarkSourceVersion(ctx, matchedID, req.state, req.revision); err != nil {
						return ingestResult{}, err
					}
				} else if current, err := tx.GetCurrent(ctx, matchedID); err != nil {
					return ingestResult{}, err
				} else if current.Base == 0 {
					if err := tx.MarkMaybeEdited(ctx, matchedID); err != nil {
						return ingestResult{}, err
					}
				}
				return ingestResult{skillID: matchedID, versionID: existing.VersionID, adopted: true}, nil
			}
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
