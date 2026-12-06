package library_test

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/tiaot33/mechbox/internal/library"
)

// globalAndProject 是 Agent 的全局和一个项目里同名的一对文件夹;技能目录由 Folder 已能看出,requireSameNameSkills 不比它。
func globalAndProject(agent library.AgentCode, project library.ProjectID, name string, global, local library.SameNameFolder) library.SameNameSkill {
	global.Scope, local.Scope = library.GlobalScope(agent), library.ProjectScope(agent, project)
	return library.SameNameSkill{Kind: library.SameNameGlobalAndProject, Name: name, First: global, Second: local}
}

// requireSameNameSkills 断言同名结果,不比技能目录(由 Folder 已能看出,多技能目录的用例专门核对)。
func requireSameNameSkills(t *testing.T, lib *library.Library, want []library.SameNameSkill) {
	t.Helper()
	got, err := lib.ListSameNameSkills(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for i := range got {
		got[i].First.Directory, got[i].Second.Directory = "", ""
	}
	if want == nil {
		want = []library.SameNameSkill{}
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ListSameNameSkills() = %#v, want %#v", got, want)
	}
}

func TestListSameNameSkillsMarksGlobalAndProjectFoldersWhetherOrNotTheLibraryInstalledThem(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	home := t.TempDir()
	setTestHome(t, home)
	lib := openTestLibrary(t)
	project, err := lib.RegisterProject(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	other, err := lib.RegisterProject(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)
	claudeProject := library.ProjectScope(library.AgentClaudeCode, project.ID)
	codexGlobal := library.GlobalScope(library.AgentCodex)

	// 库把 pdf 装进了项目,全局还有一个手动拷的 pdf。
	pdf := fetchNamedSkill(t, lib, "pdf")
	if err := lib.Install(ctx, pdf.ID, claudeProject, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	copied := writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "pdf", "hand copied")
	// 反过来:库装在全局,项目里有一个提交在仓库或自己写的同名文件夹。
	docx := fetchNamedSkill(t, lib, "docx")
	if err := lib.Install(ctx, docx.ID, claudeGlobal, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	ownDocx := writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeProject), "docx", "my docx")
	// 两处都是库装的同一个技能(无论有没有来源),认作同一个技能,不算同名冲突。
	xlsx := fetchNamedSkill(t, lib, "xlsx")
	for _, scope := range []library.Scope{claudeGlobal, claudeProject} {
		if err := lib.Install(ctx, xlsx.ID, scope, library.InstallOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	// 无来源的本地技能装到全局和项目里,也不算同名冲突。
	localDir := writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "own-local", "my local")
	_ = localDir
	fetchedLocal, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "own-local"})
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.Install(ctx, fetchedLocal.Skill.ID, claudeProject, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	// Codex 的全局和两个项目里都有 cli-tool,每个项目各一条;只在一处的不算同名。
	cli := writeUnmanagedSkill(t, scopeDirectory(t, lib, codexGlobal), "cli-tool", "from npx skills")
	cliHere := writeUnmanagedSkill(t, scopeDirectory(t, lib, library.ProjectScope(library.AgentCodex, project.ID)), "cli-tool", "vendored")
	cliThere := writeUnmanagedSkill(t, scopeDirectory(t, lib, library.ProjectScope(library.AgentCodex, other.ID)), "cli-tool", "vendored")
	writeUnmanagedSkill(t, scopeDirectory(t, lib, codexGlobal), "only-global", "")
	writeUnmanagedSkill(t, scopeDirectory(t, lib, library.ProjectScope(library.AgentCodex, project.ID)), "only-project", "")
	// 不同 Agent 之间同名不算:Claude Code 全局的 pdf 和 Codex 项目里的 pdf。
	writeUnmanagedSkill(t, scopeDirectory(t, lib, library.ProjectScope(library.AgentCodex, project.ID)), "pdf", "codex pdf")

	folder := func(scope library.Scope, name string) string {
		return filepath.Join(scopeDirectory(t, lib, scope), name)
	}
	before := snapshotTree(t, home)
	requireSameNameSkills(t, lib, []library.SameNameSkill{
		globalAndProject(library.AgentClaudeCode, project.ID, "docx", library.SameNameFolder{Folder: folder(claudeGlobal, "docx"), SkillID: docx.ID}, library.SameNameFolder{Folder: ownDocx}),
		globalAndProject(library.AgentClaudeCode, project.ID, "pdf", library.SameNameFolder{Folder: copied}, library.SameNameFolder{Folder: folder(claudeProject, "pdf"), SkillID: pdf.ID}),
		globalAndProject(library.AgentCodex, project.ID, "cli-tool", library.SameNameFolder{Folder: cli}, library.SameNameFolder{Folder: cliHere}),
		globalAndProject(library.AgentCodex, other.ID, "cli-tool", library.SameNameFolder{Folder: cli}, library.SameNameFolder{Folder: cliThere}),
	})
	if after := snapshotTree(t, home); !reflect.DeepEqual(after, before) {
		t.Fatalf("ListSameNameSkills changed disk: before %v, after %v", before, after)
	}

	// 安装记录还在、文件夹不在了的,Agent 看不到,不算同名。
	if err := os.RemoveAll(folder(claudeProject, "pdf")); err != nil {
		t.Fatal(err)
	}
	// 项目不在这台机器上时那里没有结果。
	if err := os.RemoveAll(other.Path); err != nil {
		t.Fatal(err)
	}
	got, err := lib.ListSameNameSkills(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, skill := range got {
		names = append(names, string(skill.Second.Scope.Agent)+"/"+skill.Name)
	}
	if want := []string{"claude-code/docx", "codex/cli-tool"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("ListSameNameSkills() names = %v, want %v", names, want)
	}
}

func TestSameNameRuleComesWithTheAgent(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	home := t.TempDir()
	setTestHome(t, home)
	lib := openTestLibrary(t)
	project, err := lib.RegisterProject(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// 和 Codex 共用目录的自定义 Agent 也看得到同名,但没有已知规则,只标出同名。
	custom, err := lib.AddAgent(ctx, library.AgentInput{Name: "Shared", GlobalDirectories: []string{"~/.agents/skills"}, ProjectDirectories: []string{".agents/skills"}})
	if err != nil {
		t.Fatal(err)
	}
	rules := map[library.AgentCode]library.SameNameRule{}
	for _, agent := range listAgents(t, lib) {
		rules[agent.Code] = agent.SameName
	}
	want := map[library.AgentCode]library.SameNameRule{
		library.AgentClaudeCode: library.SameNameGlobalWins,
		library.AgentCodex:      library.SameNameBothShown,
		custom.Code:             library.SameNameUnknown,
	}
	if !reflect.DeepEqual(rules, want) {
		t.Fatalf("Agent.SameName = %v, want %v", rules, want)
	}

	global := writeUnmanagedSkill(t, scopeDirectory(t, lib, library.GlobalScope(library.AgentCodex)), "pdf", "")
	local := writeUnmanagedSkill(t, scopeDirectory(t, lib, library.ProjectScope(library.AgentCodex, project.ID)), "pdf", "")
	pair := func(agent library.AgentCode) library.SameNameSkill {
		return globalAndProject(agent, project.ID, "pdf", library.SameNameFolder{Folder: global}, library.SameNameFolder{Folder: local})
	}
	requireSameNameSkills(t, lib, []library.SameNameSkill{pair(library.AgentCodex), pair(custom.Code)})
}

func TestListSameNameSkillsMatchesTheNameInSkillMD(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	project, err := lib.RegisterProject(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	global := scopeDirectory(t, lib, library.GlobalScope(library.AgentCodex))
	local := scopeDirectory(t, lib, library.ProjectScope(library.AgentCodex, project.ID))
	write := func(directory, folder, name string) string {
		path := filepath.Join(directory, folder)
		writeFile(t, filepath.Join(path, "SKILL.md"), []byte("---\nname: "+name+"\ndescription: d\n---\n"), 0o644)
		return path
	}
	// 文件夹名不同、SKILL.md 里的 name 相同:Agent 认作同名。全局里有两个 name 相同的文件夹时各一条。
	pdf := write(global, "pdf", "pdf")
	pdfCopy := write(global, "pdf-copy", "pdf")
	pdfTools := write(local, "pdf-tools", "pdf")
	// 文件夹名相同、name 不同:不同名。
	write(global, "notes", "notes")
	write(local, "notes", "team-notes")
	// frontmatter 读不出时按文件夹名。
	broken := filepath.Join(global, "broken")
	writeFile(t, filepath.Join(broken, "SKILL.md"), []byte("no frontmatter\n"), 0o644)
	brokenHere := filepath.Join(local, "broken")
	writeFile(t, filepath.Join(brokenHere, "SKILL.md"), []byte("no frontmatter\n"), 0o644)

	requireSameNameSkills(t, lib, []library.SameNameSkill{
		globalAndProject(library.AgentCodex, project.ID, "broken", library.SameNameFolder{Folder: broken}, library.SameNameFolder{Folder: brokenHere}),
		globalAndProject(library.AgentCodex, project.ID, "pdf", library.SameNameFolder{Folder: pdf}, library.SameNameFolder{Folder: pdfTools}),
		globalAndProject(library.AgentCodex, project.ID, "pdf", library.SameNameFolder{Folder: pdfCopy}, library.SameNameFolder{Folder: pdfTools}),
	})
}

func TestListSameNameSkillsTreatsIdenticalUnmanagedCopyAsSameSkill(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	projectDir := t.TempDir()
	project, err := lib.RegisterProject(ctx, projectDir)
	if err != nil {
		t.Fatal(err)
	}
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)
	claudeProject := library.ProjectScope(library.AgentClaudeCode, project.ID)

	// 无来源的本地技能装在全局;项目里有一份内容一模一样的未纳管副本,也认作同一个技能,不算同名冲突。
	writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "my-skill", "same body")
	fetched, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "my-skill"})
	if err != nil {
		t.Fatal(err)
	}
	copyDir := writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeProject), "my-skill", "same body")
	requireSameNameSkills(t, lib, nil)

	// 一旦项目里的那份内容改了,不再是同一份内容,按不同同名技能标出。
	writeFile(t, filepath.Join(copyDir, "SKILL.md"), []byte("---\nname: my-skill\ndescription: edited copy\n---\n"), 0o644)
	requireSameNameSkills(t, lib, []library.SameNameSkill{
		globalAndProject(
			library.AgentClaudeCode,
			project.ID,
			"my-skill",
			library.SameNameFolder{Folder: filepath.Join(scopeDirectory(t, lib, claudeGlobal), "my-skill"), SkillID: fetched.Skill.ID},
			library.SameNameFolder{Folder: copyDir},
		),
	})
}

func TestFetchRecognizesIdenticalSourcelessSkillInsteadOfCreatingDuplicate(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)

	// 先从 Agent 全局目录入库一个没有来源的本地技能。
	writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "helper", "shared content")
	initial, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "helper"})
	if err != nil {
		t.Fatal(err)
	}
	if initial.Skill.CollectionID != 0 {
		t.Fatalf("CollectionID = %d, want 0 (sourceless)", initial.Skill.CollectionID)
	}

	// 再从另一个本地文件夹来源引入内容完全一致的同名技能:应认作同一个技能并接上来源,不新建第二个同名技能。
	sourceRoot := t.TempDir()
	writeUnmanagedSkill(t, sourceRoot, "helper", "shared content")
	preview, err := lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: sourceRoot})
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.Candidates) != 1 || preview.Candidates[0].MatchesSkillID != initial.Skill.ID {
		t.Fatalf("preview candidates = %#v, want MatchesSkillID = %d", preview.Candidates, initial.Skill.ID)
	}
	fetched, err := lib.Fetch(ctx, preview.ID, []string{"helper"})
	if err != nil {
		t.Fatal(err)
	}
	if len(fetched) != 1 {
		t.Fatalf("len(fetched) = %d, want 1", len(fetched))
	}
	if fetched[0].ID != initial.Skill.ID {
		t.Fatalf("fetched ID = %d, want existing sourceless skill ID %d", fetched[0].ID, initial.Skill.ID)
	}
	if fetched[0].Source.Type != library.SourceLocal || fetched[0].CollectionID == 0 {
		t.Fatalf("fetched Source = %+v (collection %d), want local source attached", fetched[0].Source, fetched[0].CollectionID)
	}
	skills, err := lib.ListSkills(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(skills) != 1 {
		t.Fatalf("ListSkills() = %d skills, want 1 (no duplicate)", len(skills))
	}
	scopes, err := lib.ListSkillScopes(ctx, library.SkillScopeFilter{SkillID: initial.Skill.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(scopes) != 1 || scopes[0].Scope != claudeGlobal {
		t.Fatalf("ListSkillScopes() = %+v, want preserved global install", scopes)
	}
}

func TestFetchUnmanagedAdoptsDifferentContentIntoExistingSkill(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)
	codexGlobal := library.GlobalScope(library.AgentCodex)

	// 先在 Claude Code 全局入库一个无来源的 review。
	writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "review", "original body")
	first, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "review"})
	if err != nil {
		t.Fatal(err)
	}
	// Codex 全局里有一份同名但内容改过的 review,用户显式选择归入已有技能。
	codexFolder := writeUnmanagedSkill(t, scopeDirectory(t, lib, codexGlobal), "review", "tweaked body")
	adopted, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: codexGlobal, Name: "review", AdoptInto: first.Skill.ID})
	if err != nil {
		t.Fatal(err)
	}
	if !adopted.Matched || adopted.Skill.ID != first.Skill.ID {
		t.Fatalf("adopted = %#v, want matched skill %d", adopted, first.Skill.ID)
	}
	// 磁盘不改字节,库里只有一个技能,巡检 Codex 那一处为 modified。
	if got, err := os.ReadFile(filepath.Join(codexFolder, "SKILL.md")); err != nil || string(got) != "---\nname: review\ndescription: tweaked body\n---\n# review\n" {
		t.Fatalf("codex SKILL.md changed = %q, %v", got, err)
	}
	skills, err := lib.ListSkills(ctx)
	if err != nil || len(skills) != 1 {
		t.Fatalf("ListSkills() = %d, %v; want 1 skill", len(skills), err)
	}
	inspected, err := lib.InspectSkillScopes(ctx, library.SkillScopeFilter{SkillID: first.Skill.ID, Scope: &codexGlobal})
	if err != nil || len(inspected) != 1 || inspected[0].Status != library.SkillScopeModified {
		t.Fatalf("InspectSkillScopes(codex) = %#v, %v; want modified", inspected, err)
	}
}

func TestFetchUnmanagedAdoptIntoRejectsDifferentNameAndAlreadyInstalledInSameScope(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)
	codexGlobal := library.GlobalScope(library.AgentCodex)

	writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "review", "original body")
	first, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "review"})
	if err != nil {
		t.Fatal(err)
	}

	// 不同技能名的未纳管文件夹不允许通过 AdoptInto 强行归入。
	otherFolder := writeUnmanagedSkill(t, scopeDirectory(t, lib, codexGlobal), "other", "different skill")
	_, err = lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: codexGlobal, Name: "other", AdoptInto: first.Skill.ID})
	requireErrorDetails(t, err, library.FailedPrecondition, library.ErrorDetails{Path: otherFolder, SkillID: first.Skill.ID, Name: "review"})

	// 同一个目录里已经装着 review,再把同目录下另一份同名异内容的 review-copy 归入 review 时应拒绝,不能静默假成功。
	copyFolder := filepath.Join(scopeDirectory(t, lib, claudeGlobal), "review-copy")
	writeFile(t, filepath.Join(copyFolder, "SKILL.md"), []byte("---\nname: review\ndescription: tweaked in same dir\n---\n# review\n"), 0o644)

	unmanaged := listUnmanagedSkills(t, lib)
	var foundCopy *library.UnmanagedSkill
	for i := range unmanaged {
		if unmanaged[i].Folder == copyFolder {
			foundCopy = &unmanaged[i]
		}
	}
	if foundCopy == nil || foundCopy.SkillName != "review" {
		t.Fatalf("unmanaged review-copy = %#v, want SkillName = %q", foundCopy, "review")
	}
	_, err = lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "review-copy", AdoptInto: first.Skill.ID})
	requireErrorDetails(t, err, library.FailedPrecondition, library.ErrorDetails{Path: copyFolder, SkillID: first.Skill.ID})
}

func TestFetchAdoptsSourcelessSkillEvenWhenSourcedDuplicateExists(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)

	// 先入库一个较早的无来源 helper(内容 X)。
	writeUnmanagedSkill(t, scopeDirectory(t, lib, claudeGlobal), "helper", "shared content")
	sourceless, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "helper"})
	if err != nil {
		t.Fatal(err)
	}
	// 再从来源 A 入库一个较晚的、内容不同的 helper(内容 Y),随后把来源 A 改成内容 X 并更新,
	// 使得库里同时存在较新版本的有来源 helper(内容 X)和较早版本的无来源 helper(内容 X)。
	sourceA := t.TempDir()
	writeUnmanagedSkill(t, sourceA, "helper", "initial from A")
	previewA, err := lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: sourceA})
	if err != nil {
		t.Fatal(err)
	}
	sourced := fetchSkills(t, lib, previewA, []string{"helper"})[0]
	writeUnmanagedSkill(t, sourceA, "helper", "shared content")
	plan, err := lib.PlanUpdate(ctx, sourced.CollectionID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{sourced.ID}}); err != nil {
		t.Fatal(err)
	}

	// 从来源 B 预览并入库同内容 X 的 helper:有来源的副本不能遮蔽无来源的 sourceless。
	sourceB := t.TempDir()
	writeUnmanagedSkill(t, sourceB, "helper", "shared content")
	previewB, err := lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: sourceB})
	if err != nil {
		t.Fatal(err)
	}
	if len(previewB.Candidates) != 1 || previewB.Candidates[0].MatchesSkillID != sourceless.Skill.ID {
		t.Fatalf("previewB candidates = %#v, want MatchesSkillID = %d", previewB.Candidates, sourceless.Skill.ID)
	}
	fetched := fetchSkills(t, lib, previewB, []string{"helper"})
	if fetched[0].ID != sourceless.Skill.ID {
		t.Fatalf("fetched ID = %d, want sourceless ID %d", fetched[0].ID, sourceless.Skill.ID)
	}
	if skills, err := lib.ListSkills(ctx); err != nil || len(skills) != 2 {
		t.Fatalf("ListSkills() = %d, %v; want 2 skills (no 3rd duplicate)", len(skills), err)
	}
}

func TestFetchUnmanagedWithSourceDoesNotAutoMergeEditedVariantIntoSourcelessSkill(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	home := t.TempDir()
	setTestHome(t, home)
	repo := writeGitHubRepo(t, map[string]repoFile{
		"skills/pdf/SKILL.md": {content: []byte(skillDocument("pdf", "v1")), mode: 0o644},
	})
	serveGitHubAPI(t, inspectGitHubRepo(t, repo))
	blockGitHubClone(t)
	lib := openTestLibrary(t)
	claudeGlobal := library.GlobalScope(library.AgentClaudeCode)
	codexGlobal := library.GlobalScope(library.AgentCodex)

	// 先在 Claude Code 全局入库一个无来源的 pdf,内容与远端最新版 v1 一致。
	writeFile(t, filepath.Join(scopeDirectory(t, lib, claudeGlobal), "pdf", "SKILL.md"), []byte(skillDocument("pdf", "v1")), 0o644)
	initial, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "pdf"})
	if err != nil {
		t.Fatal(err)
	}
	// Codex 全局里是用户基于 v1 改过的版本,npx skills 来源记录记着当初安装的是远端 v1 的树哈希。
	writeFile(t, filepath.Join(scopeDirectory(t, lib, codexGlobal), "pdf", "SKILL.md"), []byte(skillDocument("pdf", "v1 edited locally")), 0o644)
	writeSourceRecords(t, filepath.Join(home, ".agents", ".skill-lock.json"), 3, map[string]map[string]string{
		"pdf": {"source": "owner/repo", "sourceType": "github", "sourceUrl": "https://github.com/owner/repo.git", "ref": "main", "skillFolderHash": gitRevParse(t, repo, "HEAD:skills/pdf")},
	})

	// 磁盘内容与库里无来源技能不同(req.base != nil):不自动强行合并进已有无来源技能,而是作为带来源的新技能入库并保留两版。
	fetched, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: codexGlobal, Name: "pdf", SourceInput: "owner/repo", SourceRef: "main"})
	if err != nil {
		t.Fatal(err)
	}
	if fetched.Skill.ID == initial.Skill.ID || fetched.Matched {
		t.Fatalf("fetched = %#v, want new independent skill distinct from sourceless ID %d", fetched, initial.Skill.ID)
	}
	if !fetched.Skill.Edited || fetched.Skill.CollectionID == 0 {
		t.Fatalf("fetched Skill = %#v, want Edited = true with source attached", fetched.Skill)
	}
	versions, err := lib.ListVersions(ctx, fetched.Skill.ID)
	if err != nil || len(versions) != 2 {
		t.Fatalf("ListVersions(new) = %#v, %v; want 2 versions (base v1 + local edit)", versions, err)
	}
	if versions[1].BasedOn != versions[0].ID || versions[1].MaybeEdited {
		t.Fatalf("edited version = %#v, want BasedOn = %d and MaybeEdited = false", versions[1], versions[0].ID)
	}
	// 原 Claude Code 无来源技能保持完好不动(未改版本、未静默改来源)。
	kept, err := lib.GetSkill(ctx, initial.Skill.ID)
	if err != nil || kept.CollectionID != 0 || kept.VersionID != initial.Skill.VersionID {
		t.Fatalf("original sourceless skill = %#v, %v; want untouched", kept, err)
	}
	requireScopeStatus(t, lib, initial.Skill.ID, claudeGlobal, library.SkillScopeCurrent)
	requireScopeStatus(t, lib, fetched.Skill.ID, codexGlobal, library.SkillScopeCurrent)
}

func TestPreviewFetchMatchesSourcelessSkillAccuratelyForGitHubAndWellKnown(t *testing.T) {
	t.Parallel()
	t.Run("github", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		setTestHome(t, t.TempDir())
		repo := writeGitHubRepo(t, map[string]repoFile{
			"single-vs-multi/SKILL.md":       {content: []byte(skillDocument("single-vs-multi", "same md")), mode: 0o644},
			"single-vs-multi/scripts/run.sh": {content: []byte("#!/bin/sh\necho hi\n"), mode: 0o755},
			"multi/SKILL.md":                 {content: []byte(skillDocument("multi", "multi md")), mode: 0o644},
			"multi/scripts/run.sh":           {content: []byte("#!/bin/sh\necho ok\n"), mode: 0o755},
		})
		serveGitHubAPI(t, inspectGitHubRepo(t, repo))
		blockGitHubClone(t)
		lib := openTestLibrary(t)
		claudeGlobal := library.GlobalScope(library.AgentClaudeCode)

		// 无来源 single-vs-multi 只有 SKILL.md(远端多了一个 scripts/run.sh),不能误标为 MatchesSkillID。
		writeFile(t, filepath.Join(scopeDirectory(t, lib, claudeGlobal), "single-vs-multi", "SKILL.md"), []byte(skillDocument("single-vs-multi", "same md")), 0o644)
		if _, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "single-vs-multi"}); err != nil {
			t.Fatal(err)
		}
		// 无来源 multi 与远端多文件完全一致,GitHub 预览应准确标出 MatchesSkillID。
		writeFile(t, filepath.Join(scopeDirectory(t, lib, claudeGlobal), "multi", "SKILL.md"), []byte(skillDocument("multi", "multi md")), 0o644)
		writeFile(t, filepath.Join(scopeDirectory(t, lib, claudeGlobal), "multi", "scripts", "run.sh"), []byte("#!/bin/sh\necho ok\n"), 0o755)
		multi, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "multi"})
		if err != nil {
			t.Fatal(err)
		}

		ghPreview, err := lib.PreviewFetch(ctx, gitHubRequest())
		if err != nil {
			t.Fatal(err)
		}
		byName := map[string]library.Candidate{}
		for _, c := range ghPreview.Candidates {
			byName[c.Name] = c
		}
		if byName["single-vs-multi"].MatchesSkillID != 0 {
			t.Fatalf("GitHub single-vs-multi MatchesSkillID = %d, want 0 (remote has extra file)", byName["single-vs-multi"].MatchesSkillID)
		}
		if byName["multi"].MatchesSkillID != multi.Skill.ID {
			t.Fatalf("GitHub multi MatchesSkillID = %d, want %d", byName["multi"].MatchesSkillID, multi.Skill.ID)
		}
	})

	t.Run("well-known", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		isolateGit(t)
		setTestHome(t, t.TempDir())
		site := serveSite(t)
		legacyIndex(t, site, "https://docs.example", map[string]map[string]string{
			"wk-skill": {"SKILL.md": skillDocument("wk-skill", "wk body"), "notes.md": "extra"},
		})
		lib := openTestLibrary(t)
		claudeGlobal := library.GlobalScope(library.AgentClaudeCode)

		// 无来源 wk-skill 与 well-known 站点多文件完全一致,well-known 预览应准确标出 MatchesSkillID。
		writeFile(t, filepath.Join(scopeDirectory(t, lib, claudeGlobal), "wk-skill", "SKILL.md"), []byte(skillDocument("wk-skill", "wk body")), 0o644)
		writeFile(t, filepath.Join(scopeDirectory(t, lib, claudeGlobal), "wk-skill", "notes.md"), []byte("extra"), 0o644)
		wk, err := lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: claudeGlobal, Name: "wk-skill"})
		if err != nil {
			t.Fatal(err)
		}

		wkPreview, err := lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: "https://docs.example"})
		if err != nil {
			t.Fatal(err)
		}
		if len(wkPreview.Candidates) != 1 || wkPreview.Candidates[0].MatchesSkillID != wk.Skill.ID {
			t.Fatalf("well-known candidates = %#v, want MatchesSkillID = %d", wkPreview.Candidates, wk.Skill.ID)
		}
		// 预览探针拉取过的候选会被缓存复用给 Fetch,即使之后远端文件被移除也无需二次下载。
		site.remove("https://docs.example/.well-known/skills/wk-skill/notes.md")
		fetched := fetchSkills(t, lib, wkPreview, []string{"wk-skill"})
		if len(fetched) != 1 || fetched[0].ID != wk.Skill.ID || fetched[0].Source.Type != library.SourceWellKnown {
			t.Fatalf("fetched well-known = %#v, want reused sourceless skill %d", fetched, wk.Skill.ID)
		}
	})
}
