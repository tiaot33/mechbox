package library

import (
	"cmp"
	"context"
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/tiaot33/mechbox/internal/library/internal/market"
	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
	"github.com/tiaot33/mechbox/internal/library/internal/source/catalog"
	"github.com/tiaot33/mechbox/internal/library/internal/store"
)

// SkillSourceCandidate 是在 skills.sh 上为一个没有来源的技能找到的候选来源,可直接传给 [Library.AttachSource]。
type SkillSourceCandidate struct {
	// SourceInput 是来源输入(格式同 PreviewFetchRequest.Input:GitHub 仓库为 owner/repo,well-known 站点为 https://<站点>)。
	SourceInput string `json:"source_input"`
	// DetailURL 是 skills.sh 上该技能的详情页链接,可能为空。
	DetailURL string `json:"detail_url,omitempty"`
	// Installs 是 skills.sh 记录的安装次数,没有记录时为 nil。
	Installs *int64 `json:"installs,omitempty"`
	// Followed 为 true 表示库里已经在跟随这个来源的集合。
	Followed bool `json:"followed,omitzero"`
	// Similarity 是该候选来源中的技能内容与库里当前版本的相似度(0 到 1);来源读取失败或未包含该技能时为 0。
	Similarity float64 `json:"similarity,omitzero"`
	// Matched 为 true 表示来源内容与库里当前版本达到匹配阈值(不低于 60%),界面据此优先推荐。
	Matched bool `json:"matched,omitzero"`
}

// FindSkillSources 在 skills.sh 上为库里一个技能(不论有没有来源)搜索候选来源,并读取各候选来源与当前版本比对内容相似度。
// 候选按库里已在跟的来源(按集合顺序)优先、再按是否达到匹配阈值与相似度从高到低、最后按 skills.sh 原顺序排列。
// 即使某个来源暂时读不出或相似度低于 60%,skills.sh 上同名的候选仍会返回(Matched 为 false),作为兜底供用户自行判断与绑定或更换来源。
// skills.sh 不可达、响应异常或权限错误时直接返回错误,不静默吞错。只读:不改库、不改磁盘,联网期间不持库锁。
// 错误:技能不存在返回 NotFound;skills.sh 请求失败返回对应网络错误。
func (l *Library) FindSkillSources(ctx context.Context, id SkillID) (candidates []SkillSourceCandidate, err error) {
	defer func() { err = typedError(err) }()
	name, files, err := l.skillFilesForSourceSearch(ctx, id)
	if err != nil {
		return nil, err
	}
	found, err := l.searchMarketSources(ctx, []sourceQuery{{name: name, files: files}}, true)
	if err != nil {
		return nil, err
	}
	return found[0], nil
}

type sourceQuery struct {
	name  string
	files []skillfile.File
}

type marketHit struct {
	input     string
	skillName string
	detailURL string
	installs  *int64
	order     int
}

func (l *Library) searchMarketSources(ctx context.Context, queries []sourceQuery, strictError bool) ([][]SkillSourceCandidate, error) {
	results := make([][]SkillSourceCandidate, len(queries))
	for i := range results {
		results[i] = []SkillSourceCandidate{}
	}
	if len(queries) == 0 {
		return results, nil
	}
	searched := map[string][]marketHit{}
	for _, query := range queries {
		searched[query.name] = nil
	}
	limit := make(parallelLimit, maxSourceSearches)
	var mu sync.Mutex
	var firstErr error
	var wg sync.WaitGroup
	for name := range maps.Clone(searched) {
		wg.Go(func() {
			limit.do(ctx, func() {
				found, err := market.Search(ctx, l.client, name)
				if err != nil {
					if strictError {
						mu.Lock()
						if firstErr == nil {
							firstErr = err
						}
						mu.Unlock()
					}
					return
				}
				var hits []marketHit
				for _, item := range found {
					if _, input, ok := catalog.SearchInputs(item.Source, item.Name); ok && strings.EqualFold(item.Name, name) && !slices.ContainsFunc(hits, func(h marketHit) bool { return h.input == input }) {
						hits = append(hits, marketHit{input: input, skillName: item.Name, detailURL: item.DetailURL, installs: item.Installs, order: len(hits)})
					}
				}
				mu.Lock()
				searched[name] = hits
				mu.Unlock()
			})
		})
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	type sourceSkill struct{ input, name string }
	wanted := map[string][]marketHit{}
	for _, hits := range searched {
		for _, hit := range hits {
			if !slices.ContainsFunc(wanted[hit.input], func(h marketHit) bool { return strings.EqualFold(h.skillName, hit.skillName) }) {
				wanted[hit.input] = append(wanted[hit.input], hit)
			}
		}
	}
	if len(wanted) == 0 {
		return results, nil
	}
	opened := map[string]store.Source{}
	fetched := map[sourceSkill][]skillfile.File{}
	reads := make(parallelLimit, maxSourceReads)
	for input, hits := range wanted {
		wg.Go(func() {
			reads.do(ctx, func() {
				openedSource, err := l.openSource(ctx, input, "")
				if err != nil {
					return
				}
				mu.Lock()
				opened[input] = store.Source{Type: openedSource.target.Type, Locator: openedSource.target.Locator}
				mu.Unlock()
				for _, hit := range hits {
					skills, err := openedSource.snapshot.Fetch(ctx, []string{hit.skillName})
					if err != nil || len(skills) != 1 {
						continue
					}
					mu.Lock()
					fetched[sourceSkill{input, strings.ToLower(hit.skillName)}] = skills[0].Files
					mu.Unlock()
				}
			})
		})
	}
	wg.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	followed, totalFollowed, err := l.followedRanksWithCount(ctx, opened)
	if err != nil {
		return nil, err
	}
	for i, query := range queries {
		hits := searched[query.name]
		if len(hits) == 0 {
			continue
		}
		type ranked struct {
			candidate SkillSourceCandidate
			rank      int
			order     int
		}
		items := make([]ranked, 0, len(hits))
		for _, hit := range hits {
			rank, ok := followed[hit.input]
			if !ok {
				rank = totalFollowed
			}
			var score float64
			if remoteFiles, ok := fetched[sourceSkill{hit.input, strings.ToLower(hit.skillName)}]; ok {
				score = skillfile.Similarity(query.files, remoteFiles)
			}
			items = append(items, ranked{
				candidate: SkillSourceCandidate{
					SourceInput: hit.input,
					DetailURL:   hit.detailURL,
					Installs:    hit.installs,
					Followed:    rank < totalFollowed,
					Similarity:  score,
					Matched:     score >= renameSimilarity,
				},
				rank:  rank,
				order: hit.order,
			})
		}
		slices.SortFunc(items, func(a, b ranked) int {
			return cmp.Or(
				cmp.Compare(a.rank, b.rank),
				compareBoolDesc(a.candidate.Matched, b.candidate.Matched),
				cmp.Compare(b.candidate.Similarity, a.candidate.Similarity),
				cmp.Compare(a.order, b.order),
			)
		})
		candidates := make([]SkillSourceCandidate, len(items))
		for j, item := range items {
			candidates[j] = item.candidate
		}
		results[i] = candidates
	}
	return results, nil
}

func compareBoolDesc(a, b bool) int {
	if a == b {
		return 0
	}
	if a {
		return -1
	}
	return 1
}

func (l *Library) skillFilesForSourceSearch(ctx context.Context, id SkillID) (string, []skillfile.File, error) {
	ctx, unlock := l.sharedOperation(ctx)
	defer unlock()
	row, err := l.store.GetSkill(ctx, int64(id))
	if err != nil {
		return "", nil, err
	}
	current, err := l.store.GetCurrent(ctx, int64(id))
	if err != nil {
		return "", nil, err
	}
	return row.Name, current.Files, nil
}

// AttachSourceRequest 指定给库里一个没有来源的技能接上哪个来源。
type AttachSourceRequest struct {
	SkillID SkillID `json:"skill_id"`
	// SourceInput 是来源,格式与识别规则同 PreviewFetchRequest.Input;界面预填 npx skills 的来源记录认出的来源
	// (SkillScopeInspection.SourceInput,或显示在这个技能下的未纳管技能的 UnmanagedSkill.SourceInput)。来源里按技能名找这个技能。
	SourceInput string `json:"source_input"`
	// SourceRef 是来源的分支或 tag,同 PreviewFetchRequest.Ref,只对 Git 类来源有意义;预填同上的 SourceRef。
	SourceRef string `json:"source_ref,omitempty"`
	// Replace 为 true 时允许给已经有来源的技能更换成新的来源(保留版本历史、各处安装、组与备注,并清掉旧来源的检查更新结论);
	// 为 false 时技能已有来源返回 FailedPrecondition。
	Replace bool `json:"replace,omitzero"`
}

// AttachSource 给库里一个没有来源的技能接上来源:之后它和从这个来源入库的技能一样,进这个来源的集合(库里已有这个来源时进已有的集合),
// 照常检查更新、更新与回滚。技能 ID、版本历史、各处安装、组与备注都不变,不改磁盘,也不新增版本。
// 先按入库预览的规则识别并读取来源(联网期间不持库锁),在来源里按技能名取这个技能。这个来源还没有集合时,和入库一样按整个来源
// 记下当时有哪些技能,都算用户见过;已有集合时只把这个技能记为见过,集合上原来的新技能照旧提示。
// 当前版本和来源里的是什么关系(不比可执行位),按先后:
//   - 和来源里这个技能现在的内容一致:就是来源里的那一版(带来源版本,Skill.Revision),不再算用户的修改,检查更新照常。
//   - npx skills 的来源记录(各 Agent 目录里这个技能的文件夹与同名文件夹的,见 UnmanagedSkill.SourceInput)里有记着同一个来源、
//     哈希又对得上当前版本的:是当初从这个来源装的原样,作者的旧版,来源版本未知,检查更新按内容比较,不算用户的修改。
//   - 当前版本是用目录里的修改更新进来的(SkillVersion.BasedOn 不为空):照旧算这份修改,检查更新只看来源里的和它所基于的那一版相比有没有改过。
//   - 其余:说不清有没有用户的修改,标为 SkillVersion.MaybeEdited,检查更新按内容比较,更新计划提示会换掉修改。
//
// 错误:SourceInput 为空返回 InvalidArgument(Details.Field 为 source_input),来源识别不了时 Details.Field 为 source_input / source_ref;
// 技能不存在返回 NotFound;技能已经有来源返回 FailedPrecondition;来源里没有这个技能返回 NotFound(Details.Name 为技能名);
// 这个来源的集合里已经有同名的技能返回 AlreadyExists(Details.SkillID 为那个技能,Details.Name 为技能名);读来源期间库被拉回替换返回 Conflict。
// 来源连不上、读不了等同入库预览。失败时库不变。
func (l *Library) AttachSource(ctx context.Context, req AttachSourceRequest) (skill Skill, err error) {
	defer func() { err = typedError(err) }()
	const operation = "attach source"
	input := strings.TrimSpace(req.SourceInput)
	if input == "" {
		return Skill{}, argumentError(operation, "source_input", "a source input is required")
	}
	name, prevSourceID, replica, err := l.skillForAttach(ctx, operation, req.SkillID, req.Replace)
	if err != nil {
		return Skill{}, err
	}
	opened, err := l.openSource(ctx, input, req.SourceRef)
	if err != nil {
		return Skill{}, err
	}
	sourced, err := opened.skill(ctx, name)
	if err != nil {
		return Skill{}, err
	}
	ctx, unlock := l.sharedOperation(ctx)
	defer unlock()
	records, err := l.sourceRecordsOf(ctx, req.SkillID, name, input, req.SourceRef)
	if err != nil {
		return Skill{}, err
	}
	var row store.Skill
	err = l.store.InTx(ctx, func(tx *store.Tx) error {
		if err := tx.RequireReplica(ctx, replica); err != nil {
			return err
		}
		if current, err := tx.GetSkill(ctx, int64(req.SkillID)); err != nil {
			return err
		} else if current.Source.ID != prevSourceID || current.Name != name {
			return preconditionError(operation, "the skill changed while the source was read", ErrorDetails{SkillID: req.SkillID})
		}
		followed, err := tx.FollowedSource(ctx, sourced.record.Type, sourced.record.Locator)
		if err != nil {
			return err
		}
		var sourceID int64
		if prevSourceID != 0 && followed == prevSourceID {
			sourceID = prevSourceID
			if err := tx.MarkSeen(ctx, sourceID, []string{name}); err != nil {
				return err
			}
		} else {
			sourceID, err = joinCollection(ctx, tx, operation, sourced, name, followed == 0)
			if err != nil {
				return err
			}
		}
		if err := tx.AttachSource(ctx, int64(req.SkillID), sourceID); err != nil {
			return err
		}
		current, err := tx.GetCurrent(ctx, int64(req.SkillID))
		if err != nil {
			return err
		}
		switch {
		case skillfile.SameContentFiles(current.Files, sourced.skill.Files):
			err = tx.MarkSourceVersion(ctx, int64(req.SkillID), string(sourced.skill.State), sourced.revision)
		case slices.ContainsFunc(records, func(record sourceRecord) bool { return record.Matches(current.Files) }):
			err = tx.MarkSourceVersion(ctx, int64(req.SkillID), "", "")
		case prevSourceID != 0 && sourceID != prevSourceID:
			err = tx.ResetSourceVersion(ctx, int64(req.SkillID))
		case current.Base == 0:
			err = tx.MarkMaybeEdited(ctx, int64(req.SkillID))
		}
		if err != nil {
			return err
		}
		row, err = tx.GetSkill(ctx, int64(req.SkillID))
		return err
	})
	if err != nil {
		return Skill{}, err
	}
	return l.skillOf(row)
}

func (l *Library) skillForAttach(ctx context.Context, operation string, id SkillID, replace bool) (string, int64, string, error) {
	ctx, unlock := l.sharedOperation(ctx)
	defer unlock()
	row, err := l.store.GetSkill(ctx, int64(id))
	if err != nil {
		return "", 0, "", err
	}
	if row.Source.ID != 0 && !replace {
		return "", 0, "", preconditionError(operation, "the skill already has a source", ErrorDetails{SkillID: id})
	}
	replica, err := l.store.Replica(ctx)
	return row.Name, row.Source.ID, replica, err
}

func (l *Library) sourceRecordsOf(ctx context.Context, id SkillID, name, input, ref string) ([]sourceRecord, error) {
	folders, err := l.readableScopeFolders(ctx)
	if err != nil {
		return nil, err
	}
	records := l.sourceRecords()
	var found []sourceRecord
	for _, folder := range folders {
		if folder.skillID != id && (folder.skillID != 0 || skillName(folder.Folder) != name) {
			continue
		}
		if record, ok := records.find(ctx, folder.target, name, folder.Name); ok && record.from(input, ref) {
			found = append(found, record)
		}
	}
	return found, nil
}
