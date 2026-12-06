package library_test

import (
	"path/filepath"
	"reflect"
	"testing"

	"github.com/tiaot33/mechbox/internal/library"
)

// 给没有来源的技能接上来源记录里记着的来源

// sourcelessPDF 在 Claude Code 全局放一份 body 的 pdf,不带来源入库,返回这个没有来源的技能。
func (f sourcedSkillFixture) sourcelessPDF(t *testing.T, body string) library.Skill {
	t.Helper()
	f.writeDisk(t, body)
	result, err := f.lib.FetchUnmanaged(t.Context(), library.FetchUnmanagedRequest{Scope: f.claude, Name: "pdf"})
	if err != nil || result.Matched || result.Skill.CollectionID != 0 {
		t.Fatalf("FetchUnmanaged() without a source = %#v, %v, want a new skill without a source", result, err)
	}
	return result.Skill
}

// recordGlobal 在全局来源记录里记下 pdf 来自 owner/repo 的 main,哈希是 hash。
func (f sourcedSkillFixture) recordGlobal(t *testing.T, hash string) {
	t.Helper()
	writeSourceRecords(t, globalRecordsPath(f.home), 3, map[string]map[string]string{
		"pdf": {"source": "owner/repo", "sourceType": "github", "sourceUrl": "https://github.com/owner/repo.git", "ref": "main", "skillFolderHash": hash},
	})
}

func (f sourcedSkillFixture) attach(t *testing.T, id library.SkillID) library.Skill {
	t.Helper()
	skill, err := f.lib.AttachSource(t.Context(), library.AttachSourceRequest{SkillID: id, SourceInput: "owner/repo", SourceRef: "main"})
	if err != nil {
		t.Fatal(err)
	}
	return skill
}

func TestAttachSourceRecordedForAnAdoptedCopy(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	pdf := f.sourcelessPDF(t, "v1")
	codex := library.GlobalScope(library.AgentCodex)
	writePDFFolder(t, filepath.Join(scopeDirectory(t, f.lib, codex), "pdf"), "v1")
	f.recordGlobal(t, f.v1Tree)
	if unmanaged := listUnmanagedSkills(t, f.lib); len(unmanaged) != 0 {
		t.Fatalf("ListUnmanagedSkills() = %#v, want the Codex copy adopted", unmanaged)
	}
	here := requireScopeStatus(t, f.lib, pdf.ID, codex, library.SkillScopeCurrent)
	if here.SourceInput != "owner/repo" || here.SourceRef != "main" {
		t.Fatalf("Codex inspection = %#v, want the recorded source owner/repo · main", here)
	}
	before := snapshotTree(t, f.home)
	group, err := f.lib.CreateGroup(ctx, "docs")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.lib.AddSkillToGroup(ctx, group.ID, pdf.ID); err != nil {
		t.Fatal(err)
	}
	scopesBefore, err := f.lib.ListSkillScopes(ctx, library.SkillScopeFilter{SkillID: pdf.ID})
	if err != nil {
		t.Fatal(err)
	}

	skill := f.attach(t, pdf.ID)
	head := gitRevParse(t, f.repo, "HEAD")
	if skill.ID != pdf.ID || skill.CollectionID == 0 || skill.Source.Type != library.SourceGitHub || skill.Revision != head || skill.VersionID != pdf.VersionID {
		t.Fatalf("AttachSource() = %#v, want pdf in the owner/repo collection at %s, same version", skill, head)
	}
	if after := snapshotTree(t, f.home); !reflect.DeepEqual(after, before) {
		t.Fatalf("AttachSource changed disk: before %v, after %v", before, after)
	}
	if versions, err := f.lib.ListVersions(ctx, pdf.ID); err != nil || len(versions) != 1 || versions[0].MaybeEdited {
		t.Fatalf("ListVersions() = %#v, %v, want the one version, as the source's", versions, err)
	}
	if scopes, err := f.lib.ListSkillScopes(ctx, library.SkillScopeFilter{SkillID: pdf.ID}); err != nil || !reflect.DeepEqual(scopes, scopesBefore) {
		t.Fatalf("ListSkillScopes() = %#v, %v, want %#v", scopes, err, scopesBefore)
	}
	if groups, err := f.lib.ListGroups(ctx); err != nil || len(groups) != 1 || !reflect.DeepEqual(groups[0].Members, []library.SkillID{pdf.ID}) {
		t.Fatalf("ListGroups() = %#v, %v, want pdf still in docs", groups, err)
	}
	if here := requireScopeStatus(t, f.lib, pdf.ID, codex, library.SkillScopeCurrent); here.SourceInput != "" {
		t.Fatalf("Codex inspection = %#v, want no recorded source once the skill has one", here)
	}
	requireCheck(t, f.lib, pdf.ID, library.UpdateCurrent, false, false)

	// 接上之后和从来源入库的一样:作者再改,照常有新版本,更新计划不提示换掉修改。
	f.publish(t, "v2")
	requireCheck(t, f.lib, pdf.ID, library.UpdateAvailable, false, true)
	if _, planned := f.planned(t, skill); planned.Edited || planned.Change != library.PlannedChanged {
		t.Fatalf("planned = %#v, want a plain change", planned)
	}

	_, err = f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: "owner/repo", SourceRef: "main"})
	requireErrorDetails(t, err, library.FailedPrecondition, library.ErrorDetails{SkillID: pdf.ID})
}

func TestAttachSourceBehindTheAuthor(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name        string
		hash        func(f sourcedSkillFixture) string
		maybeEdited bool
	}{
		{name: "record matches the library", hash: func(f sourcedSkillFixture) string { return f.v1Tree }},
		{name: "record does not match", hash: func(sourcedSkillFixture) string { return "0000" }, maybeEdited: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			f := newSourcedSkillFixture(t)
			pdf := f.sourcelessPDF(t, "v1")
			f.recordGlobal(t, tc.hash(f))
			f.publish(t, "v2")

			skill := f.attach(t, pdf.ID)
			if skill.Revision != "" || skill.Edited != tc.maybeEdited {
				t.Fatalf("AttachSource() = %#v, want an unknown revision, edited %v", skill, tc.maybeEdited)
			}
			if versions, err := f.lib.ListVersions(ctx, pdf.ID); err != nil || len(versions) != 1 || versions[0].MaybeEdited != tc.maybeEdited {
				t.Fatalf("ListVersions() = %#v, %v, want one version with MaybeEdited %v", versions, err, tc.maybeEdited)
			}
			requireCheck(t, f.lib, pdf.ID, library.UpdateAvailable, false, true)
			if _, planned := f.planned(t, skill); planned.Edited != tc.maybeEdited {
				t.Fatalf("planned = %#v, want Edited %v", planned, tc.maybeEdited)
			}
		})
	}
}

func TestAttachSourceRecordedForATeamCopy(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	pdf := f.sourcelessPDF(t, "v1")
	project := t.TempDir()
	registered, err := f.lib.RegisterProject(ctx, project)
	if err != nil {
		t.Fatal(err)
	}
	scope := library.ProjectScope(library.AgentClaudeCode, registered.ID)
	writePDFFolder(t, filepath.Join(scopeDirectory(t, f.lib, scope), "pdf"), "v1")
	writeSourceRecords(t, filepath.Join(project, "skills-lock.json"), 1, map[string]map[string]string{
		"pdf": {"source": "owner/repo", "sourceType": "github", "ref": "main", "computedHash": computedHash(f.v1Files)},
	})

	// 记在项目 skills-lock.json 里的不自动纳入,照旧显示在 pdf 下面,带着来源记录认出的来源。
	here := unmanagedIn(t, f.lib, scope, "pdf")
	if here.SkillID != pdf.ID || !here.InProjectLock || here.SourceInput != "owner/repo" || here.SourceRef != "main" {
		t.Fatalf("unmanaged = %#v, want pdf in the project lock, recorded from owner/repo · main", here)
	}
	plan, err := f.lib.PlanFetchUnmanaged(ctx, library.PlanFetchUnmanagedRequest{Scopes: []library.Scope{scope}})
	if err != nil || len(plan) != 1 || plan[0].SkillID != pdf.ID || plan[0].SourceInput != "" {
		t.Fatalf("PlanFetchUnmanaged() = %#v, %v, want pdf only recorded, without a source to fetch from", plan, err)
	}

	f.publish(t, "v2")
	skill := f.attach(t, pdf.ID)
	if skill.CollectionID == 0 || skill.Edited {
		t.Fatalf("AttachSource() = %#v, want the author's older version in the collection", skill)
	}
	if here := unmanagedIn(t, f.lib, scope, "pdf"); here.SkillID != pdf.ID || here.SourceInput != "" {
		t.Fatalf("unmanaged = %#v, want no recorded source once pdf has one", here)
	}
}

func TestAttachSourceWithSameNameInTheCollection(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	pdf := f.sourcelessPDF(t, "mine")
	sourced := fetchSkills(t, f.lib, mustPreview(t, f.lib, gitHubRequest()), []string{"pdf"})[0]

	_, err := f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: "owner/repo", SourceRef: "main"})
	requireErrorDetails(t, err, library.AlreadyExists, library.ErrorDetails{SkillID: sourced.ID, Name: "pdf"})
	if skill, err := f.lib.GetSkill(ctx, pdf.ID); err != nil || skill.CollectionID != 0 {
		t.Fatalf("GetSkill() = %#v, %v, want pdf still without a source", skill, err)
	}
}

func TestAttachSourceErrors(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	writeFile(t, filepath.Join(scopeDirectory(t, f.lib, f.claude), "xlsx", "SKILL.md"), []byte(skillDocument("xlsx", "v1")), 0o644)
	xlsx, err := f.lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: f.claude, Name: "xlsx"})
	if err != nil {
		t.Fatal(err)
	}

	_, err = f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: xlsx.Skill.ID, SourceInput: "  "})
	requireErrorDetails(t, err, library.InvalidArgument, library.ErrorDetails{Field: "source_input"})
	_, err = f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: 999, SourceInput: "owner/repo"})
	requireLibraryError(t, err, library.NotFound)
	_, err = f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: xlsx.Skill.ID, SourceInput: "owner/repo", SourceRef: "main"})
	requireErrorDetails(t, err, library.NotFound, library.ErrorDetails{Name: "xlsx"})
	if skill, err := f.lib.GetSkill(ctx, xlsx.Skill.ID); err != nil || skill.CollectionID != 0 {
		t.Fatalf("GetSkill() = %#v, %v, want xlsx still without a source", skill, err)
	}
	if collections, err := f.lib.ListCollections(ctx); err != nil || len(collections) != 0 {
		t.Fatalf("ListCollections() = %#v, %v, want none", collections, err)
	}
}

// updateFromClaude 让 Claude Code 全局的 pdf 写成 body,再用这份修改更新库里的 pdf。
func (f sourcedSkillFixture) updateFromClaude(t *testing.T, id library.SkillID, body string) library.Skill {
	t.Helper()
	f.writeDisk(t, body)
	plan, err := f.lib.PlanUpdateFromScope(t.Context(), id, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	result, err := f.lib.Update(t.Context(), library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{id}})
	if err != nil {
		t.Fatal(err)
	}
	skill := result.Skills[0].Skill
	if version := f.currentVersion(t, skill); version.BasedOn == 0 {
		t.Fatalf("version = %#v, want an edit from the scope", version)
	}
	return skill
}

func TestAttachSourceAfterUpdatingFromAScope(t *testing.T) {
	t.Parallel()
	t.Run("the edit is what the author has now", func(t *testing.T) {
		f := newSourcedSkillFixture(t)
		pdf := f.sourcelessPDF(t, "v1")
		f.updateFromClaude(t, pdf.ID, "v2")
		f.publish(t, "v2")

		skill := f.attach(t, pdf.ID)
		if skill.Edited || skill.Revision != gitRevParse(t, f.repo, "HEAD") {
			t.Fatalf("AttachSource() = %#v, want the author's version, not an edit", skill)
		}
		if version := f.currentVersion(t, skill); version.BasedOn != 0 {
			t.Fatalf("version = %#v, want no longer based on the earlier version", version)
		}
		requireCheck(t, f.lib, pdf.ID, library.UpdateCurrent, false, false)
		// 作者退回 v1:库里是 v2,照常报有新版本，不当成用户的修改。
		f.publish(t, "v1")
		requireCheck(t, f.lib, pdf.ID, library.UpdateAvailable, false, true)
		if _, planned := f.planned(t, skill); planned.Edited {
			t.Fatalf("planned = %#v, want a plain change", planned)
		}
	})
	t.Run("the record confirms the author's older version", func(t *testing.T) {
		f := newSourcedSkillFixture(t)
		pdf := f.sourcelessPDF(t, "mine")
		f.updateFromClaude(t, pdf.ID, "v1")
		f.recordGlobal(t, f.v1Tree)
		f.publish(t, "v2")

		skill := f.attach(t, pdf.ID)
		if skill.Edited {
			t.Fatalf("AttachSource() = %#v, want the author's older version, not an edit", skill)
		}
		requireCheck(t, f.lib, pdf.ID, library.UpdateAvailable, false, true)
		if _, planned := f.planned(t, skill); planned.Edited {
			t.Fatalf("planned = %#v, want a plain change", planned)
		}
	})
	t.Run("other edits stay edits", func(t *testing.T) {
		f := newSourcedSkillFixture(t)
		pdf := f.sourcelessPDF(t, "v1")
		f.updateFromClaude(t, pdf.ID, "edited")

		skill := f.attach(t, pdf.ID)
		if !skill.Edited {
			t.Fatalf("AttachSource() = %#v, want the edit kept", skill)
		}
		// 修改基于的 v1 就是作者现在的:作者没再改，不报有新版本。
		requireCheck(t, f.lib, pdf.ID, library.UpdateCurrent, false, false)
	})
}

func TestAttachSourceKeepsTheNewSkillsOfTheCollection(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	docx := fetchSkills(t, f.lib, mustPreview(t, f.lib, gitHubRequest()), []string{"docx"})[0]
	writeFile(t, filepath.Join(f.repo, "skills", "xlsx", "SKILL.md"), []byte(skillDocument("xlsx", "v1")), 0o644)
	commitGit(t, f.repo, "add xlsx")
	f.api.Swap(inspectGitHubRepo(t, f.repo))
	requireCheck(t, f.lib, docx.ID, library.UpdateCurrent, false, false)
	pdf := f.sourcelessPDF(t, "v1")

	skill := f.attach(t, pdf.ID)
	collections, err := f.lib.ListCollections(ctx)
	if err != nil || len(collections) != 1 || collections[0].ID != skill.CollectionID ||
		!reflect.DeepEqual(collections[0].Skills, []library.SkillID{docx.ID, pdf.ID}) || !reflect.DeepEqual(collections[0].NewSkills, []string{"xlsx"}) {
		t.Fatalf("ListCollections() = %#v, %v, want docx and pdf, xlsx still new", collections, err)
	}
}

func TestFindSkillSourcesSearchesRanksAndSurfacesErrors(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	redirectGitHubClone(t, f.repo)
	site := serveSearchedSite(t, f.api)

	// 另建一个同名但内容完全不同的 well-known 站点作为低相似度兜底候选。
	site.put("https://other.example/.well-known/skills/index.json", mustJSON(t, map[string]any{
		"skills": []map[string]any{{"name": "pdf", "description": "other", "files": []string{"SKILL.md"}}},
	}))
	site.put("https://other.example/.well-known/skills/pdf/SKILL.md", []byte("---\nname: pdf\ndescription: totally different\n---\n# Unrelated\n"))
	// 再加一个读不出来的站点作为兜底候选。
	site.statuses["https://down.example/.well-known/skills/index.json"] = 503

	// 库里已入库一个无来源的 pdf(内容与 f.repo 的 v1 一致)。
	pdf := f.sourcelessPDF(t, "v1")

	// skills.sh 按大小写不敏感匹配,返回三个候选:先列低相似度和不可读的,最后列真正匹配的仓库。
	site.searchResults(t, "pdf",
		[2]string{"PDF", "other.example"},
		[2]string{"pdf", "down.example"},
		[2]string{"pdf", "owner/repo"},
	)
	got, err := f.lib.FindSkillSources(ctx, pdf.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 {
		t.Fatalf("FindSkillSources() = %#v, want 3 candidates including fallbacks", got)
	}
	if got[0].SourceInput != "owner/repo" || !got[0].Matched || got[0].Similarity < 0.99 {
		t.Fatalf("top candidate = %#v, want matched owner/repo", got[0])
	}
	if got[1].Matched || got[2].Matched {
		t.Fatalf("fallback candidates should not be marked matched: %#v", got[1:])
	}

	// 接上来源后仍可调用 FindSkillSources 供更换来源使用;不带 Replace 调 AttachSource 返回 FailedPrecondition,带 Replace: true 可切换到新来源。
	if _, err := f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: got[0].SourceInput}); err != nil {
		t.Fatal(err)
	}
	again, err := f.lib.FindSkillSources(ctx, pdf.ID)
	if err != nil || len(again) != 3 {
		t.Fatalf("FindSkillSources(sourced) = %#v, %v, want 3 candidates for replacing source", again, err)
	}
	if _, err := f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: "https://other.example"}); !library.IsCode(err, library.FailedPrecondition) {
		t.Fatalf("AttachSource(sourced, Replace=false) error = %v, want FailedPrecondition", err)
	}
	replaced, err := f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: "https://other.example", Replace: true})
	if err != nil {
		t.Fatal(err)
	}
	if replaced.Source.Type != library.SourceWellKnown || replaced.ID != pdf.ID {
		t.Fatalf("replaced skill = %#v, want well-known source with same skill ID", replaced)
	}
	// 不存在的技能返回 NotFound。
	if _, err := f.lib.FindSkillSources(ctx, 999999); !library.IsCode(err, library.NotFound) {
		t.Fatalf("FindSkillSources(missing) error = %v, want NotFound", err)
	}

	// skills.sh 不可达时直接报错,不静默返回空列表。
	docxDir := writeUnmanagedSkill(t, scopeDirectory(t, f.lib, library.GlobalScope(library.AgentClaudeCode)), "orphan", "body")
	_ = docxDir
	orphan, err := f.lib.FetchUnmanaged(ctx, library.FetchUnmanagedRequest{Scope: library.GlobalScope(library.AgentClaudeCode), Name: "orphan"})
	if err != nil {
		t.Fatal(err)
	}
	site.statuses["https://skills.sh/api/search?limit=20&q=orphan"] = 502
	if _, err := f.lib.FindSkillSources(ctx, orphan.Skill.ID); !library.IsCode(err, library.SourceUnreachable) {
		t.Fatalf("FindSkillSources(502) error = %v, want SourceUnreachable", err)
	}
}

func TestAttachSourceReplaceSameSourceAndDifferentSourceClearsStaleMetadata(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newSourcedSkillFixture(t)
	redirectGitHubClone(t, f.repo)
	site := serveSearchedSite(t, f.api)
	site.put("https://other.example/.well-known/skills/index.json", mustJSON(t, map[string]any{
		"skills": []map[string]any{{"name": "pdf", "description": "other", "files": []string{"SKILL.md"}}},
	}))
	site.put("https://other.example/.well-known/skills/pdf/SKILL.md", []byte(skillDocument("pdf", "from other source")))

	// 从 owner/repo 入库 pdf(带 GitHub commit revision 与 source_state),再在 Claude Code 目录修改并更新进库(形成 base_version_id != NULL)。
	preview, err := f.lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: "owner/repo"})
	if err != nil {
		t.Fatal(err)
	}
	pdf := fetchSkills(t, f.lib, preview, []string{"pdf"})[0]
	if pdf.Revision == "" {
		t.Fatalf("expected non-empty initial GitHub revision")
	}
	if err := f.lib.Install(ctx, pdf.ID, f.claude, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(scopeDirectory(t, f.lib, f.claude), "pdf", "SKILL.md"), []byte(skillDocument("pdf", "edited locally")), 0o644)
	editPlan, err := f.lib.PlanUpdateFromScope(ctx, pdf.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.lib.Update(ctx, library.UpdateRequest{Plan: editPlan.ID, Skills: []library.SkillID{pdf.ID}}); err != nil {
		t.Fatal(err)
	}

	// 1. Replace: true 选回当前同一个来源(owner/repo):不报指向自身的 AlreadyExists,正常返回该技能。
	same, err := f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: "owner/repo", Replace: true})
	if err != nil {
		t.Fatalf("AttachSource(same source, Replace=true) error = %v", err)
	}
	if same.ID != pdf.ID || same.CollectionID != pdf.CollectionID {
		t.Fatalf("same = %#v, want same skill & collection", same)
	}

	// 2. Replace: true 换到内容不同的新来源(https://other.example):旧来源的 revision/source_state/base_version_id 必须清零并置 MaybeEdited。
	switched, err := f.lib.AttachSource(ctx, library.AttachSourceRequest{SkillID: pdf.ID, SourceInput: "https://other.example", Replace: true})
	if err != nil {
		t.Fatalf("AttachSource(other source, Replace=true) error = %v", err)
	}
	if switched.Source.Type != library.SourceWellKnown || switched.Revision != "" || !switched.Edited {
		t.Fatalf("switched = %#v, want well-known source with cleared Revision and Edited = true", switched)
	}
	versions, err := f.lib.ListVersions(ctx, pdf.ID)
	if err != nil {
		t.Fatal(err)
	}
	current := versions[len(versions)-1]
	if current.BasedOn != 0 || !current.MaybeEdited || current.Revision != "" {
		t.Fatalf("current version after switch = %#v, want BasedOn=0, MaybeEdited=true, Revision=''", current)
	}
	// 向新来源检查更新应正常发现有新版本(不会拿旧 GitHub source_state 错判)。
	checked, err := f.lib.CheckUpdates(ctx, []library.CollectionID{switched.CollectionID})
	if err != nil {
		t.Fatal(err)
	}
	if len(checked) != 1 || len(checked[0].Skills) != 1 || checked[0].Skills[0].LastUpdateCheck == nil || checked[0].Skills[0].LastUpdateCheck.Status != library.UpdateAvailable {
		t.Fatalf("CheckUpdates(switched) = %#v, want UpdateAvailable", checked)
	}
}
