package library

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/tiaot33/mechbox/internal/library/internal/agentdir"
	"github.com/tiaot33/mechbox/internal/library/internal/skillfile"
	"github.com/tiaot33/mechbox/internal/library/internal/skilllock"
	"github.com/tiaot33/mechbox/internal/library/internal/source"
	"github.com/tiaot33/mechbox/internal/library/internal/source/discovery"
	"github.com/tiaot33/mechbox/internal/library/internal/store"
)

// FetchUnmanagedRequest 是对作用域里一个不是库装的技能入库:ListUnmanagedSkills 列出的一条,按作用域、技能目录与文件夹名指定。
// 内容和库里某个版本完全一致时只给那个技能补记安装,SourceInput 不起作用;否则 SourceInput 为空时作为没有来源的技能入库,
// 给出时按这个来源入库,进它的集合,照常检查更新、更新与回滚。
type FetchUnmanagedRequest struct {
	Scope Scope `json:"scope"`
	// Directory 是 UnmanagedSkill.Directory,即文件夹所在的技能目录;为空时是这个 Agent 这一层级的第 1 个目录。
	Directory string `json:"directory,omitempty"`
	Name      string `json:"name"` // UnmanagedSkill.Name,即技能文件夹名
	// SourceInput 是技能的来源,格式与识别规则同 PreviewFetchRequest.Input;入库确认里预填 UnmanagedSkill.SourceInput,
	// 用户可以改成别的来源链接,或清空。来源里按 SKILL.md 里的 name 找这个技能。
	SourceInput string `json:"source_input,omitempty"`
	// SourceRef 是来源的分支或 tag,同 PreviewFetchRequest.Ref,只对 Git 类来源有意义;预填 UnmanagedSkill.SourceRef。
	SourceRef string `json:"source_ref,omitempty"`
	// AdoptInto 不为 0 时表示用户显式把这个同名但内容不同的未纳管文件夹归入库里已有的该技能(补记为该技能装在这个作用域,
	// 磁盘不改任何字节,之后巡检按实际内容显示为 modified/current,可按需用目录修改更新或重新安装)。不能与 SourceInput / SourceRef 同传。
	AdoptInto SkillID `json:"adopt_into,omitzero"`
}

// FetchUnmanagedResult 是从作用域入库的结果。
type FetchUnmanagedResult struct {
	// Skill 是记为装在这个作用域的库里的技能:新入库的技能,或 Matched 时内容一致的那个技能。
	Skill Skill `json:"skill"`
	// Matched 为 true 表示文件夹的内容和库里这个技能的某个版本完全一致:没有新建技能,只给它补记了这一处安装。
	Matched bool `json:"matched,omitzero"`
}

// FetchUnmanaged 把作用域里一个不是库装的技能入库,交给库管:磁盘上什么都不改(文件夹是符号链接时照样是符号链接),
// 读出文件夹的内容(文件夹是符号链接时读它指向的内容,受入库的读取上限约束)成为库里的版本,并记为直接安装在这个作用域;
// 入库后巡检这一处与库里的版本一致。
// 别的作用域里不是库装的文件夹和这一处解析符号链接后是同一个文件夹时(如 npx skills 的布局:真实文件夹在 Codex 的目录里,
// Claude Code 的目录里是指过去的链接),一并记为直接安装在那里,同一个文件夹不用在每个 Agent 的作用域里各入库一次;
// 只是内容一样、却是另一个文件夹的不算,它可能是用户故意留的一份;提交在项目仓库里、记在项目的 skills-lock.json 里的那一处
// 也不算,它归项目仓库管。
// 读同一个目录、已经认得到这个技能的 Agent 不另记。会一并记下的地方见 UnmanagedSkill.SameFolder;读不出来的作用域跳过,不影响这次入库。
// 文件夹名和技能名不同时,这一处按原来的文件夹名记录(SkillScope.Folder),之后重新安装才换成技能名。
// 入库之后,用户在库外(如命令行工具)再改这个文件夹,巡检报为 modified;提交在项目仓库里的文件夹也能入库,
// 之后在 app 里更新、重新安装它会改动仓库里的文件。确认框据此提醒。
//
// 内容和库里某个技能的某个版本一致(文件路径与内容都相同,不比可执行位;即 UnmanagedSkill.SkillID 不为 0)时,不论带不带 SourceInput、
// 带的是哪个来源,都不新建技能,只给那个技能补记这一处安装(Matched;和它的当前版本一致的优先,其次是最新的旧版本,
// 巡检相应为 current 或 stale)。这个 Agent 已经在这个作用域的另一个技能目录装着这个技能时(另一份内容一样、或是某个旧版的文件夹)
// 返回 FailedPrecondition(Details.Path 为文件夹,Details.SkillID 为那个技能):一个技能在一个作用域里只记一处,也不新建内容重复的技能。
// 同一个技能不会因为用了另一个来源链接入库而在库里多出一个。
// 这时不读 SourceInput 给的来源(连不上也不影响),不记下这个来源,也不进它的集合。
//
// 没有 SourceInput、内容又和库里的哪个版本都对不上时,新建一个没有来源的技能(见 Skill),名字取 SKILL.md frontmatter 的 name,描述取 description。
//
// 有 SourceInput、内容和库里的哪个版本都对不上时,先按入库预览的规则识别并读取来源(联网期间不持库锁),在来源里按 SKILL.md 的 name 取这个技能,
// 再进这个来源的集合(库里已有这个来源时进已有的集合),和入库一样按整个来源记下当时有哪些技能,都算用户见过:
//   - 集合里已有同名技能:返回 AlreadyExists。它可能是这个技能在来源里现在的那一版(UnmanagedSkill.SourceLatestOf),
//     这时用更新把库里的技能换成这一版,之后这一处就和库里的当前版本一致。
//   - 内容和来源里的一致:新技能的版本就是来源里的那一版,带来源版本(Skill.Revision),检查更新照常。
//   - 内容和来源里的不一样:新技能的版本就是磁盘上的内容。下面说的来源记录是 npx skills 的来源记录(见 UnmanagedSkill.SourceInput),
//     只在请求里的来源就是来源记录认出的来源时用它:
//   - 来源记录里记的哈希和磁盘内容对得上:能确认这是当初装的原样、只是落后于作者,作为作者的旧版,来源版本未知(Revision 为空),
//     第一次检查更新就按内容报为有新版本。
//   - 来源记录里记的哈希对不上磁盘内容,却和来源里现在的这个技能对得上:装的就是来源现在这一版,磁盘不一样是用户之后改的。
//     先记下来源里的那一版,再把磁盘上的内容记为基于它的修改(SkillVersion.BasedOn,来源版本沿用它的),
//     和用目录里的修改更新之后一样:检查更新只看来源从那一版之后有没有改过,更新计划里这个技能为 PlannedSkill.Edited。
//   - 其余情况(没有来源记录、记录里没有哈希、哈希哪一份都对不上):说不清有没有用户的修改,来源版本未知,版本标为
//     SkillVersion.MaybeEdited,第一次检查更新就按内容报为有新版本,更新计划里这个技能为 PlannedSkill.Edited,更新会换掉这份修改。
//
// 错误:作用域不合法、Name 不是合法的文件夹名、Directory 不是这个 Agent 这一层级的技能目录返回 InvalidArgument(Details.Field 为 scope / name / directory);
// Agent 不存在或在候选池里、项目不存在返回 NotFound;
// 作用域根目录不存在返回 FailedPrecondition(Details.Path 为根目录,项目带 ProjectID);技能目录里没有这个技能文件夹(不存在,
// 或根上没有 SKILL.md)返回 NotFound(Details.Path 为文件夹);这一处已经是库装的(哪个 Agent 在这个文件夹上有安装记录都算)
// 返回 FailedPrecondition(Details.Path 为文件夹,Details.SkillID 为装在这里的技能);文件夹里有不是普通文件的东西返回
// FailedPrecondition(Details.Path);SKILL.md 不是有效的技能描述(缺 frontmatter、name 或 description)或超出读取上限
// 返回 SourceInvalid(Details.Path 为文件夹)。
// 有 SourceInput 时另有:来源输入无效、或 SourceRef 用在不是 Git 类的来源上返回 InvalidArgument(Details.Field 为 source_input / source_ref;
// 只给 SourceRef 时为 source_ref);来源连不上返回 SourceUnreachable;来源里没有这个技能返回 NotFound(Details.Name 为技能名);
// 读来源期间文件夹里的技能名变了返回 FailedPrecondition(Details.Path 为文件夹);集合里已有同名技能、内容又和它的哪个版本都对不上返回
// AlreadyExists(Details.SkillID 为那个技能,Details.Name 为技能名)。失败时库和磁盘都不变。
func (l *Library) FetchUnmanaged(ctx context.Context, req FetchUnmanagedRequest) (result FetchUnmanagedResult, err error) {
	defer func() { err = typedError(err) }()
	const operation = "fetch unmanaged skill"
	if !validFolderName(req.Name) {
		return FetchUnmanagedResult{}, argumentError(operation, "name", "invalid skill folder name")
	}
	input := strings.TrimSpace(req.SourceInput)
	if req.AdoptInto < 0 {
		return FetchUnmanagedResult{}, argumentError(operation, "adopt_into", "skill ID must be positive")
	}
	if req.AdoptInto != 0 && (input != "" || req.SourceRef != "") {
		return FetchUnmanagedResult{}, argumentError(operation, "adopt_into", "adopt_into cannot be combined with a source")
	}
	if input == "" && req.SourceRef != "" {
		return FetchUnmanagedResult{}, argumentError(operation, "source_ref", "a ref needs a source input")
	}
	requested := []FolderInScope{{Scope: req.Scope, Directory: req.Directory, Name: req.Name}}
	if req.AdoptInto != 0 {
		ctx, unlock := l.exclusiveOperation(ctx)
		defer unlock()
		return l.adoptIntoSkill(ctx, operation, requested, req.AdoptInto)
	}
	if input == "" {
		ctx, unlock := l.exclusiveOperation(ctx)
		defer unlock()
		return l.fetchFolders(ctx, operation, requested, nil)
	}
	result, matched, name, err := l.fetchIfMatched(ctx, operation, requested)
	if err != nil || matched {
		return result, err
	}
	opened, err := l.openSource(ctx, input, req.SourceRef)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	sourced, err := opened.skill(ctx, name)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	ctx, unlock := l.exclusiveOperation(ctx)
	defer unlock()
	return l.fetchFolders(ctx, operation, requested, &unmanagedSource{name: name, skill: sourced, input: input, ref: req.SourceRef})
}

type unmanagedFolder struct {
	target resolvedScope
	name   string
	path   string
	disk   diskFiles
	parsed discovery.Candidate
}

func representative(folders []unmanagedFolder) diskFiles {
	disk := folders[0].disk
	for _, folder := range folders[1:] {
		disk = disk.or(folder.disk)
	}
	return disk
}

func (l *Library) fetchIfMatched(ctx context.Context, operation string, requested []FolderInScope) (result FetchUnmanagedResult, matched bool, name string, err error) {
	ctx, unlock := l.exclusiveOperation(ctx)
	defer unlock()
	folders, skillID, err := l.unmanagedFolders(ctx, operation, requested)
	if err != nil {
		return FetchUnmanagedResult{}, false, "", err
	}
	if skillID == 0 {
		return FetchUnmanagedResult{}, false, folders[0].parsed.Name, nil
	}
	result, err = l.fetchWithoutSource(ctx, folders, skillID)
	return result, err == nil, "", err
}

type unmanagedSource struct {
	name       string
	skill      sourcedSkill
	input, ref string
}

func (l *Library) fetchFolders(ctx context.Context, operation string, requested []FolderInScope, source *unmanagedSource) (FetchUnmanagedResult, error) {
	folders, matched, err := l.unmanagedFolders(ctx, operation, requested)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	if matched != 0 || source == nil {
		return l.fetchWithoutSource(ctx, folders, matched)
	}
	if folders[0].parsed.Name != source.name {
		return FetchUnmanagedResult{}, preconditionError(operation, "the skill folder changed while the source was read", ErrorDetails{Path: folders[0].path})
	}
	return l.fetchWithSource(ctx, operation, folders, source.skill, source.input, source.ref)
}

func (l *Library) unmanagedFolders(ctx context.Context, operation string, requested []FolderInScope) ([]unmanagedFolder, int64, error) {
	folders := make([]unmanagedFolder, 0, len(requested))
	for _, each := range requested {
		folder, err := l.unmanagedFolder(ctx, operation, each)
		if err != nil {
			return nil, 0, err
		}
		if len(folders) > 0 && !folder.disk.same(folders[0].disk.digests) {
			return nil, 0, preconditionError(operation, "the folders have different content", ErrorDetails{Path: folder.path})
		}
		folders = append(folders, folder)
	}
	matched, _, err := matchingSkill(ctx, l.store, folders[0].disk)
	if err != nil || matched == 0 {
		return folders, matched, err
	}
	for _, folder := range folders {
		place, err := l.installedAt(ctx, SkillID(matched), folder.target)
		if err != nil {
			return nil, 0, err
		}
		if place.installed() && place.target.relative != folder.target.relative {
			return nil, 0, preconditionError(operation, "the agent already has this skill in another directory", ErrorDetails{Path: folder.path, SkillID: SkillID(matched)})
		}
	}
	return folders, matched, nil
}

func (l *Library) unmanagedFolder(ctx context.Context, operation string, req FolderInScope) (unmanagedFolder, error) {
	target, err := l.resolveScope(ctx, operation, req.Scope)
	if err != nil {
		return unmanagedFolder{}, err
	}
	if target, err = l.scopeIn(operation, target, req.Directory); err != nil {
		return unmanagedFolder{}, err
	}
	if err := target.requireRoot(operation); err != nil {
		return unmanagedFolder{}, err
	}
	path := agentdir.FolderPath(target.directory, req.Name)
	folders, err := agentdir.List(ctx, target.directory)
	if err != nil {
		return unmanagedFolder{}, err
	}
	if !slices.ContainsFunc(folders, func(found agentdir.Folder) bool { return found.Name == req.Name }) {
		return unmanagedFolder{}, &Error{Code: NotFound, Message: operation + ": no skill folder with this name in the scope", Details: ErrorDetails{Path: path}}
	}
	claimants, err := l.store.Claimants(ctx, req.Name, 0)
	if err != nil {
		return unmanagedFolder{}, err
	}
	for _, other := range claimants {
		if sameProject(other.Scope.ProjectID, target.ProjectID) && target.reads(other.Directory) {
			return unmanagedFolder{}, preconditionError(operation, "the folder is installed by the library", ErrorDetails{Path: path, SkillID: SkillID(other.SkillID)})
		}
	}
	disk, parsed, err := readSkillFolder(ctx, operation, path, req.Name)
	if err != nil {
		return unmanagedFolder{}, err
	}
	return unmanagedFolder{target: target, name: req.Name, path: path, disk: disk, parsed: parsed}, nil
}

func (l *Library) withSameFolders(ctx context.Context, operation string, folders []unmanagedFolder) ([]unmanagedFolder, error) {
	found, err := l.readableScopeFolders(ctx)
	if err != nil {
		return nil, err
	}
	same := sameFolders{folders: found, committed: l.committedFolders(), records: l.sourceRecords()}
	paths := make([]string, len(folders))
	for i, folder := range folders {
		paths[i] = folder.path
	}
	canonical, err := agentdir.CanonicalAll(ctx, paths)
	if err != nil {
		return nil, err
	}
	result := slices.Clone(folders)
	for i, folder := range folders {
		for _, other := range same.of(ctx, folder.target, canonical[i]) {
			if slices.ContainsFunc(result, func(listed unmanagedFolder) bool {
				return listed.target.scope() == other.target.scope() || listed.target.sharesFolderWith(other.target)
			}) {
				continue
			}
			companion, err := l.unmanagedFolder(ctx, operation, FolderInScope{Scope: other.target.scope(), Directory: other.target.relative, Name: other.Name})
			if err != nil || companion.parsed.Name != folders[0].parsed.Name {
				continue
			}
			result = append(result, companion)
		}
	}
	return result, nil
}

func (l *Library) adoptIntoSkill(ctx context.Context, operation string, requested []FolderInScope, targetID SkillID) (FetchUnmanagedResult, error) {
	if _, err := l.store.GetSkill(ctx, int64(targetID)); err != nil {
		return FetchUnmanagedResult{}, err
	}
	folders := make([]unmanagedFolder, 0, len(requested))
	for _, each := range requested {
		folder, err := l.unmanagedFolder(ctx, operation, each)
		if err != nil {
			return FetchUnmanagedResult{}, err
		}
		place, err := l.installedAt(ctx, targetID, folder.target)
		if err != nil {
			return FetchUnmanagedResult{}, err
		}
		if place.installed() && place.target.relative != folder.target.relative {
			return FetchUnmanagedResult{}, preconditionError(operation, "the agent already has this skill in another directory", ErrorDetails{Path: folder.path, SkillID: targetID})
		}
		folders = append(folders, folder)
	}
	return l.fetchWithoutSource(ctx, folders, int64(targetID))
}

func (l *Library) fetchWithoutSource(ctx context.Context, folders []unmanagedFolder, matched int64) (FetchUnmanagedResult, error) {
	folders, err := l.withSameFolders(ctx, "fetch unmanaged skill", folders)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	folder, disk := folders[0], representative(folders)
	var row store.Skill
	err = l.store.InTx(ctx, func(tx *store.Tx) error {
		now := clockNow()
		id := matched
		if id == 0 {
			ingested, err := ingestSkill(ctx, tx, ingestRequest{
				name:    folder.parsed.Name,
				version: store.NewVersion{Description: folder.parsed.Description, Files: disk.files, CreatedAt: now},
			})
			if err != nil {
				return err
			}
			id = ingested.skillID
		}
		if err := recordFetchedFolders(ctx, tx, id, folders, now); err != nil {
			return err
		}
		var err error
		row, err = tx.GetSkill(ctx, id)
		return err
	})
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	skill, err := l.skillOf(row)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	return FetchUnmanagedResult{Skill: skill, Matched: matched != 0}, nil
}

type sourcedSkill struct {
	record   store.Source
	skill    source.Skill
	revision string
	names    []string
}

type openedSource struct {
	target   source.Target
	snapshot source.Snapshot
	names    []string
}

func (l *Library) openSource(ctx context.Context, input, ref string) (*openedSource, error) {
	target, field, err := l.previewTarget(ctx, PreviewFetchRequest{Input: input, Ref: ref})
	if err != nil {
		return nil, sourceField(inputField(err, field))
	}
	snapshot := target.Snapshot
	if snapshot == nil {
		if snapshot, err = l.sources.Open(ctx, target.Type, target.Locator, target.Subpath, nil); err != nil {
			return nil, sourceField(inputField(err, "input"))
		}
	}
	return &openedSource{target: target, snapshot: snapshot}, nil
}

func (o *openedSource) skill(ctx context.Context, name string) (sourcedSkill, error) {
	if len(o.target.Names) > 0 && !slices.Contains(o.target.Names, name) {
		return sourcedSkill{}, &source.NotFoundError{What: source.MissingSkill, Name: name}
	}
	skills, err := o.snapshot.Fetch(ctx, []string{name})
	if err != nil {
		return sourcedSkill{}, err
	}
	if o.names == nil {
		if o.names, err = o.snapshot.Names(ctx); err != nil {
			return sourcedSkill{}, err
		}
	}
	return sourcedSkill{record: store.Source{Type: o.target.Type, Locator: o.target.Locator}, skill: skills[0], revision: o.snapshot.Revision(), names: o.names}, nil
}

func sourceField(err error) error {
	if typed, ok := errors.AsType[*Error](err); ok && typed.Code == InvalidArgument {
		switch typed.Details.Field {
		case "", "input":
			typed.Details.Field = "source_input"
		case "ref":
			typed.Details.Field = "source_ref"
		}
	}
	return err
}

func (l *Library) fetchWithSource(ctx context.Context, operation string, folders []unmanagedFolder, sourced sourcedSkill, input, ref string) (FetchUnmanagedResult, error) {
	folders, err := l.withSameFolders(ctx, operation, folders)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	folder, disk := folders[0], representative(folders)
	reference := skillfile.Digests(sourced.skill.Files)
	files := disk.as(reference)
	untouched, editedLatest := false, false
	records := l.sourceRecords()
	for _, each := range folders {
		if entry, ok := records.find(ctx, each.target, each.parsed.Name, each.name); ok {
			if !entry.from(input, ref) {
				continue
			}
			eachFiles := each.disk.as(reference)
			matches := entry.Matches(eachFiles)
			untouched = untouched || matches
			editedLatest = editedLatest || !matches && entry.Matches(sourced.skill.Files)
		}
	}
	name := sourced.skill.Name
	var row store.Skill
	err = l.store.InTx(ctx, func(tx *store.Tx) error {
		now := clockNow()
		sourceID, err := joinCollection(ctx, tx, operation, sourced, name, true)
		if err != nil {
			return err
		}
		var base *store.NewVersion
		version := store.NewVersion{Description: folder.parsed.Description, Files: files, CreatedAt: now}
		state := ""
		revision := ""
		switch {
		case skillfile.SameContentFiles(files, sourced.skill.Files):
			version.Files, version.State, version.Revision = sourced.skill.Files, string(sourced.skill.State), sourced.revision
			state, revision = string(sourced.skill.State), sourced.revision
		case editedLatest && !untouched:
			base = &store.NewVersion{Description: sourced.skill.Description, Files: sourced.skill.Files, State: string(sourced.skill.State), Revision: sourced.revision, CreatedAt: now}
			version.Revision = sourced.revision
			state, revision = string(sourced.skill.State), sourced.revision
		default:
			version.MaybeEdited = !untouched
		}
		ingested, err := ingestSkill(ctx, tx, ingestRequest{
			sourceID: sourceID,
			name:     name,
			base:     base,
			version:  version,
			revision: revision,
			state:    state,
		})
		if err != nil {
			return err
		}
		id := ingested.skillID
		if err := recordFetchedFolders(ctx, tx, id, folders, now); err != nil {
			return err
		}
		row, err = tx.GetSkill(ctx, id)
		return err
	})
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	skill, err := l.skillOf(row)
	if err != nil {
		return FetchUnmanagedResult{}, err
	}
	return FetchUnmanagedResult{Skill: skill}, nil
}

func joinCollection(ctx context.Context, tx *store.Tx, operation string, sourced sourcedSkill, name string, seenAll bool) (int64, error) {
	sourceID, err := tx.UpsertSource(ctx, sourced.record)
	if err != nil {
		return 0, err
	}
	if seenAll {
		err = tx.ListSourceSkills(ctx, sourceID, append(sourced.names, name), sourced.revision, true)
	} else {
		err = tx.MarkSeen(ctx, sourceID, []string{name})
	}
	if err != nil {
		return 0, err
	}
	other, err := tx.FindSkill(ctx, sourceID, name)
	if err != nil {
		return 0, err
	}
	if other != 0 {
		return 0, existsError(operation, "the collection already has a skill with this name", ErrorDetails{SkillID: SkillID(other), Name: name})
	}
	return sourceID, nil
}

// PlanFetchUnmanagedRequest 指定整批入库要看哪些作用域。
type PlanFetchUnmanagedRequest struct {
	// Scopes 是要看的作用域:第一次打开 app 时是各 Agent 的全局,登记一个项目之后是各 Agent 在这个项目里。重复的只算一次。
	Scopes []Scope `json:"scopes"`
}

// PlannedUnmanagedSkill 是整批入库计划里的一个技能:这几个作用域里内容一致(文件路径与内容都相同,不比可执行位)的
// 不是库装的技能文件夹合成一条,入库成库里的一个技能,各处都记为安装。
type PlannedUnmanagedSkill struct {
	// Name 是 SKILL.md 里的 name;Error 不为空时是文件夹名。
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	// Folders 是内容一致的各处,与 ListUnmanagedSkills 列出的条目相同,按 Agent、作用域排序;几个 Agent 共用的文件夹每个 Agent 各一条。
	// 一个技能在一个作用域里只记一处安装,所以每个作用域至多一处:同一个作用域里内容一样的另一个文件夹是另一条。
	Folders []UnmanagedSkill `json:"folders"`
	// SourceInput 与 SourceRef 是从来源记录认出的来源(见 UnmanagedSkill.SourceInput),取第一处认出的;入库确认里预填,
	// 界面按它分组,认不出的单独一组。SkillID 不为 0 时为空。
	SourceInput string `json:"source_input,omitempty"`
	SourceRef   string `json:"source_ref,omitempty"`
	// SkillID、VersionID、SourceLatestOf 同 UnmanagedSkill 的同名字段,按第一处认出。SkillID 不为 0 时它就是库里的这个技能,
	// 只剩不自动纳入的那几种(见 UnmanagedSkill.SkillID):入库只给它补记各处安装,界面把这些单独列成一组。SourceLatestOf 不为 0 时是那个技能在来源里现在的那一版,
	// 按来源入库会返回 AlreadyExists,所以默认不勾,界面引导用更新换上这一版。
	SkillID        SkillID   `json:"skill_id,omitzero"`
	VersionID      VersionID `json:"version_id,omitzero"`
	SourceLatestOf SkillID   `json:"source_latest_of,omitzero"`
	// InRepository、InProjectLock 表示其中有一处提交在项目仓库里、记在项目根目录的 skills-lock.json 里
	// (见 UnmanagedSkill 的同名字段)。两者都归项目仓库管,默认不勾。
	InRepository  bool `json:"in_repository,omitzero"`
	InProjectLock bool `json:"in_project_lock,omitzero"`
	// LinkOutside 表示其中有一处是指向 Agent 目录以外的符号链接(见 UnmanagedSkill.LinkOutside),默认不勾。
	LinkOutside bool `json:"link_outside,omitzero"`
	// ModifiedAt 是各处文件夹里最近一次修改文件的时间(文件夹是符号链接时看它指向的内容)。
	ModifiedAt time.Time `json:"modified_at,omitzero"`
	// Conflict 表示计划里还有同名的另一条(内容不一样,或同一个作用域里内容一样的另一个文件夹)。同名的几条只该入库一条:
	// 默认勾最近修改的那条,其余的入库后仍是未纳管技能,之后想要再入库。
	Conflict bool `json:"conflict,omitzero"`
	// Selected 是默认是否勾选:没有 Error、不在项目仓库里、没记在 skills-lock.json 里、不是指向 Agent 目录以外的符号链接、
	// 不是库里技能在来源里现在的那一版(SourceLatestOf),同名冲突时又是最近修改的那条。
	Selected bool `json:"selected,omitzero"`
	// Error 是这个文件夹不能入库的原因,错误码同 FetchUnmanaged 读文件夹时的错误(文件夹名不能用为 InvalidArgument,
	// 文件夹里有不是普通文件的东西为 FailedPrecondition,SKILL.md 不是有效的技能描述或超出读取上限为 SourceInvalid,
	// 读不了为 Permission 等),Details.Path 为文件夹;这时 Folders 只有这一处,不和别处合并,也不算同名冲突。
	// 一个文件夹读不成不影响计划里的其余各条。
	Error *Error `json:"error,omitempty"`
}

// PlanFetchUnmanaged 是整批入库前的确认:列出这几个作用域里不是库装的技能文件夹,内容一致的合成一条,标出同名冲突与默认勾选。
// 第一次打开 app 时对各 Agent 的全局、登记一个项目之后对这个项目各 Agent 的作用域调用它,用户确认后交给 FetchUnmanagedSkills。
// 技能文件夹的认法与 ListUnmanagedSkills 相同,并读出每个文件夹的全部内容比较。不记哪些作用域看过:之后什么时候调用都是现查。
// 计划之前先照 ListUnmanagedSkills 的规则自动纳入这几个作用域里和库里某一版一致的文件夹,它们不在计划里。
// 不改磁盘。结果按 Name 排序,同名的按 ModifiedAt 从新到旧。
// 错误:作用域不合法返回 InvalidArgument(Details.Field 指向对应字段),Agent、项目不存在返回 NotFound。
func (l *Library) PlanFetchUnmanaged(ctx context.Context, req PlanFetchUnmanagedRequest) (plan []PlannedUnmanagedSkill, err error) {
	ctx, unlock := l.exclusiveOperation(ctx)
	defer unlock()
	defer func() { err = typedError(err) }()
	const operation = "plan fetch unmanaged skills"
	wanted := map[Scope]bool{}
	for _, scope := range req.Scopes {
		if _, err := l.resolveScope(ctx, operation, scope); err != nil {
			return nil, err
		}
		wanted[scope] = true
	}
	entries, err := l.adoptedUnmanaged(ctx, wanted)
	if err != nil {
		return nil, err
	}
	installed, err := l.listSkillScopes(ctx, 0, nil)
	if err != nil {
		return nil, err
	}
	entries = slices.DeleteFunc(entries, func(entry unmanagedEntry) bool {
		return entry.SkillID != 0 && slices.ContainsFunc(installed, func(skillScope SkillScope) bool {
			return skillScope.SkillID == entry.SkillID && skillScope.Scope == entry.Scope
		})
	})
	type planned struct {
		disk     diskFiles
		parsed   discovery.Candidate
		modified time.Time
		err      error
	}
	reads := make([]planned, len(entries))
	var paths []string
	var indexes []int
	for i, entry := range entries {
		if !validFolderName(entry.Name) {
			reads[i].err = &Error{Code: InvalidArgument, Message: operation + ": invalid skill folder name", Details: ErrorDetails{Field: "name", Path: entry.Folder}}
			continue
		}
		paths = append(paths, entry.Folder)
		indexes = append(indexes, i)
	}
	err = agentdir.ReadFolders(ctx, paths, maxFetchFiles, maxFetchSize, func(index int, state agentdir.FolderState) error {
		i := indexes[index]
		disk, parsed, err := parseSkillFolder(operation, entries[i].Folder, entries[i].Name, state)
		reads[i] = planned{disk: disk, parsed: parsed, modified: state.Modified, err: err}
		return nil
	})
	if err != nil {
		return nil, err
	}
	plan = []PlannedUnmanagedSkill{}
	byContent := map[string][]int{}
	var disks []diskFiles
	for i, entry := range entries {
		disk, parsed, modified, err := reads[i].disk, reads[i].parsed, reads[i].modified, reads[i].err
		if err != nil {
			failure := ErrorOf(err)
			if failure.Details.Path == "" {
				failure.Details.Path = entry.Folder
			}
			plan = append(plan, PlannedUnmanagedSkill{Name: entry.Name, Description: entry.Description, Folders: []UnmanagedSkill{entry.UnmanagedSkill}, Error: failure})
			disks = append(disks, disk)
			continue
		}
		key := disk.digests["SKILL.md"].Fingerprint
		same := slices.IndexFunc(byContent[key], func(index int) bool {
			planned := plan[index]
			return disks[index].same(disk.digests) &&
				planned.SkillID == entry.SkillID && planned.VersionID == entry.VersionID && planned.SourceLatestOf == entry.SourceLatestOf &&
				!slices.ContainsFunc(planned.Folders, func(folder UnmanagedSkill) bool { return folder.Scope == entry.Scope })
		})
		if same >= 0 {
			planned := &plan[byContent[key][same]]
			planned.Folders = append(planned.Folders, entry.UnmanagedSkill)
			planned.InRepository = planned.InRepository || entry.InRepository
			planned.InProjectLock = planned.InProjectLock || entry.InProjectLock
			planned.LinkOutside = planned.LinkOutside || entry.LinkOutside
			if modified.After(planned.ModifiedAt) {
				planned.ModifiedAt = modified
			}
			if planned.SourceInput == "" && planned.SkillID == 0 {
				planned.SourceInput, planned.SourceRef = entry.SourceInput, entry.SourceRef
			}
			continue
		}
		byContent[key] = append(byContent[key], len(plan))
		disks = append(disks, disk)
		input, ref := entry.SourceInput, entry.SourceRef
		if entry.SkillID != 0 {
			input, ref = "", ""
		}
		plan = append(plan, PlannedUnmanagedSkill{
			Name: parsed.Name, Description: parsed.Description, Folders: []UnmanagedSkill{entry.UnmanagedSkill},
			SourceInput: input, SourceRef: ref,
			SkillID: entry.SkillID, VersionID: entry.VersionID, SourceLatestOf: entry.SourceLatestOf,
			InRepository: entry.InRepository, InProjectLock: entry.InProjectLock, LinkOutside: entry.LinkOutside, ModifiedAt: modified,
		})
	}
	newest := map[string]int{}
	for index, planned := range plan {
		if planned.Error != nil {
			continue
		}
		other, ok := newest[planned.Name]
		if !ok {
			newest[planned.Name] = index
			continue
		}
		plan[index].Conflict, plan[other].Conflict = true, true
		if planned.ModifiedAt.After(plan[other].ModifiedAt) {
			newest[planned.Name] = index
		}
	}
	for index := range plan {
		planned := &plan[index]
		planned.Selected = planned.Error == nil && !planned.InRepository && !planned.InProjectLock && !planned.LinkOutside && planned.SourceLatestOf == 0 && newest[planned.Name] == index
	}
	slices.SortStableFunc(plan, func(a, b PlannedUnmanagedSkill) int {
		return cmp.Or(cmp.Compare(a.Name, b.Name), b.ModifiedAt.Compare(a.ModifiedAt))
	})
	return plan, nil
}

// FolderInScope 是作用域里的一个技能文件夹,按作用域、技能目录(UnmanagedSkill.Directory)与文件夹名(UnmanagedSkill.Name)指定。
type FolderInScope struct {
	Scope Scope `json:"scope"`
	// Directory 是文件夹所在的技能目录,写法同 UnmanagedSkill.Directory;为空时是这个 Agent 这一层级的第 1 个目录。
	Directory string `json:"directory,omitempty"`
	Name      string `json:"name"`
}

// UnmanagedFetchItem 是整批入库里的一个技能:内容完全一致的几处文件夹(通常取自 PlannedUnmanagedSkill.Folders)和它的来源。
// SourceInput、SourceRef 的规则同 FetchUnmanagedRequest:预填 PlannedUnmanagedSkill 认出的来源,用户可以改链接或清空。
type UnmanagedFetchItem struct {
	Folders     []FolderInScope `json:"folders"`
	SourceInput string          `json:"source_input,omitempty"`
	SourceRef   string          `json:"source_ref,omitempty"`
}

// FetchUnmanagedSkillsRequest 是一次确认的整批入库:用户勾选的各个技能。
type FetchUnmanagedSkillsRequest struct {
	Skills []UnmanagedFetchItem `json:"skills"`
}

// FetchedUnmanagedSkill 是整批入库里一个技能的结果,与请求里的一项一一对应。
type FetchedUnmanagedSkill struct {
	// Folders 原样取自请求。
	Folders []FolderInScope `json:"folders"`
	// Skill 是记为装在各处的库里的技能,同 FetchUnmanagedResult.Skill;Error 不为空时为零值。
	Skill Skill `json:"skill,omitzero"`
	// Matched 同 FetchUnmanagedResult.Matched:内容和库里这个技能的某个版本一致,只补记了安装。
	Matched bool `json:"matched,omitzero"`
	// Error 是这个技能没入库的原因,错误码同 FetchUnmanaged;这时库里没有记下它的任何一处,它仍是未纳管技能。
	// 另有:几处文件夹的内容不一样返回 FailedPrecondition(Details.Path 为对不上的那个文件夹)。
	Error *Error `json:"error,omitempty"`
}

// FetchUnmanagedSkills 一次确认把几个不是库装的技能入库,每个技能的规则和 FetchUnmanaged 相同:磁盘上什么都不改,
// 读出的内容成为库里的版本,记为装在各处(和 FetchUnmanaged 一样,别处同一个文件夹也一并记下);和库里某个版本完全一致的,
// 不论带不带来源都只补记安装,也不读它带的来源;其余带来源的进这个来源的集合。
// 同一个来源(SourceInput 与 SourceRef 都相同)只识别、读取一次,读来源期间不持库锁。一个技能失败不影响其余的:
// 每个技能各自成功或失败,结果按请求顺序逐条返回,失败的写在 FetchedUnmanagedSkill.Error 里,用户可以改来源或清空后单独重试。
// 同名不同内容的几份都勾上时照样逐个入库,规则同 FetchUnmanaged(带同一来源的后一份返回 AlreadyExists),只勾一份由调用方决定。
// 错误:某项没有文件夹、同一个文件夹出现在几项里、一项里有两处在同一个作用域返回 InvalidArgument(Details.Field 为 folders),文件夹名不合法为 name,
// 只给 SourceRef 为 source_ref;这时什么都不做。
func (l *Library) FetchUnmanagedSkills(ctx context.Context, req FetchUnmanagedSkillsRequest) (results []FetchedUnmanagedSkill, err error) {
	defer func() { err = typedError(err) }()
	const operation = "fetch unmanaged skills"
	if err := l.validateFetchUnmanaged(ctx, operation, req); err != nil {
		return nil, err
	}
	results = make([]FetchedUnmanagedSkill, len(req.Skills))
	names := make([]string, len(req.Skills))
	done := make([]bool, len(req.Skills))
	for index, item := range req.Skills {
		results[index].Folders = item.Folders
		if strings.TrimSpace(item.SourceInput) == "" {
			continue
		}
		fetched, matched, name, err := l.fetchIfMatched(ctx, operation, item.Folders)
		if err != nil {
			results[index].Error, done[index] = ErrorOf(err), true
			continue
		}
		if matched {
			results[index].Skill, results[index].Matched, done[index] = fetched.Skill, fetched.Matched, true
		}
		names[index] = name
	}
	type sourceKey struct{ input, ref string }
	opened := map[sourceKey]*openedSource{}
	failed := map[sourceKey]error{}
	sourced := make([]sourcedSkill, len(req.Skills))
	for index, item := range req.Skills {
		input := strings.TrimSpace(item.SourceInput)
		if input == "" || done[index] {
			continue
		}
		key := sourceKey{input, item.SourceRef}
		if opened[key] == nil && failed[key] == nil {
			if opened[key], err = l.openSource(ctx, input, item.SourceRef); err != nil {
				failed[key] = err
			}
		}
		if failed[key] != nil {
			results[index].Error = ErrorOf(failed[key])
			continue
		}
		if sourced[index], err = opened[key].skill(ctx, names[index]); err != nil {
			results[index].Error = ErrorOf(err)
		}
	}
	ctx, unlock := l.exclusiveOperation(ctx)
	defer unlock()
	for index, item := range req.Skills {
		if done[index] || results[index].Error != nil {
			continue
		}
		var source *unmanagedSource
		if input := strings.TrimSpace(item.SourceInput); input != "" {
			source = &unmanagedSource{name: names[index], skill: sourced[index], input: input, ref: item.SourceRef}
		}
		fetched, err := l.fetchFolders(ctx, operation, item.Folders, source)
		if err != nil {
			results[index].Error = ErrorOf(err)
			continue
		}
		results[index].Skill, results[index].Matched = fetched.Skill, fetched.Matched
	}
	return results, nil
}

type versionReader interface {
	VersionsWithFile(ctx context.Context, path, fingerprint string) ([]store.VersionMatch, error)
	VersionDigests(ctx context.Context, versionID int64) (map[string]skillfile.Digest, error)
}

func (l *Library) validateFetchUnmanaged(ctx context.Context, operation string, req FetchUnmanagedSkillsRequest) error {
	ctx, unlock := l.sharedOperation(ctx)
	defer unlock()
	seen := map[FolderInScope]bool{}
	for _, item := range req.Skills {
		if len(item.Folders) == 0 {
			return argumentError(operation, "folders", "each skill needs at least one folder")
		}
		scopes := map[Scope]bool{}
		for _, folder := range item.Folders {
			if !validFolderName(folder.Name) {
				return argumentError(operation, "name", "invalid skill folder name")
			}
			key := folder
			if target, err := l.resolveScope(ctx, operation, folder.Scope); err == nil {
				if target, err = l.scopeIn(operation, target, folder.Directory); err == nil {
					key.Directory = target.relative
				}
			}
			if seen[key] {
				return argumentError(operation, "folders", "a folder is given more than once")
			}
			if scopes[folder.Scope] {
				return argumentError(operation, "folders", "a skill is installed once per scope")
			}
			seen[key], scopes[folder.Scope] = true, true
		}
		if strings.TrimSpace(item.SourceInput) == "" && item.SourceRef != "" {
			return argumentError(operation, "source_ref", "a ref needs a source input")
		}
	}
	return nil
}

func recordFetchedFolders(ctx context.Context, tx *store.Tx, id int64, folders []unmanagedFolder, now time.Time) error {
	for _, folder := range folders {
		if _, err := tx.RecordFetchedSkillScope(ctx, store.NewSkillScope{SkillID: id, Scope: folder.target.Scope, Directory: folder.target.relative, Folder: folder.name, CreatedAt: now}, folder.target.sameDirectory); err != nil {
			return err
		}
	}
	return nil
}

func matchingSkill(ctx context.Context, reader versionReader, disk diskFiles) (int64, int64, error) {
	manifest, ok := disk.digests["SKILL.md"]
	if !ok {
		return 0, 0, nil
	}
	matches, err := reader.VersionsWithFile(ctx, "SKILL.md", manifest.Fingerprint)
	if err != nil {
		return 0, 0, err
	}
	for _, match := range matches {
		version, err := reader.VersionDigests(ctx, match.VersionID)
		if err != nil {
			return 0, 0, err
		}
		if disk.same(version) {
			return match.SkillID, match.VersionID, nil
		}
	}
	return 0, 0, nil
}

type recognition struct {
	skillID        SkillID
	versionID      VersionID
	sourceLatestOf SkillID
}

func recognize(ctx context.Context, reader versionReader, disk diskFiles, latests []store.SourceLatest) (recognition, error) {
	skillID, versionID, err := matchingSkill(ctx, reader, disk)
	if err != nil || skillID != 0 {
		return recognition{skillID: SkillID(skillID), versionID: VersionID(versionID)}, err
	}
	sum := skillfile.Sum(disk.files)
	for _, latest := range latests {
		if latest.Content == sum {
			return recognition{sourceLatestOf: SkillID(latest.SkillID)}, nil
		}
	}
	return recognition{}, nil
}

type sourceRecords struct {
	home agentdir.Home
	read map[string]skilllock.Records
}

type sourceRecord struct {
	skilllock.Record
	input, ref string
	recognized bool
}

func (l *Library) sourceRecords() *sourceRecords {
	return &sourceRecords{home: l.home, read: map[string]skilllock.Records{}}
}

func (r sourceRecord) from(input, ref string) bool {
	return r.recognized && r.input == input && r.ref == ref
}

func (f *sourceRecords) find(ctx context.Context, target resolvedScope, names ...string) (sourceRecord, bool) {
	root := ""
	if target.ProjectID != nil {
		root = target.root
	}
	records, ok := f.read[root]
	if !ok {
		if root == "" {
			content, _ := agentdir.ReadFile(ctx, f.home.Join(skilllock.GlobalFile))
			records = skilllock.ParseGlobal(content)
		} else {
			content, _ := agentdir.ReadFile(ctx, agentdir.Join(root, skilllock.ProjectFile))
			records = skilllock.ParseProject(content)
		}
		f.read[root] = records
	}
	record, ok := records.Find(names...)
	if !ok {
		return sourceRecord{}, false
	}
	found := sourceRecord{Record: record}
	found.input, found.ref, found.recognized = record.Input()
	if path, local := record.LocalPath(); local {
		found.input = agentdir.Resolve(root, path)
		found.recognized = found.input != ""
	}
	return found, true
}
