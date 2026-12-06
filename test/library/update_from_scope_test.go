package library_test

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/tiaot33/mechbox/internal/library"
)

// 用目录里的修改更新

func TestUpdateFromScopeTakesTheEditsAndReinstallsCheckedPlaces(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newScopeEditFixture(t)
	lib, skill := f.lib, f.skill
	writeFile(t, filepath.Join(f.directories[f.project], "pdf", "SKILL.md"), []byte(skillDocument("pdf", "edited in project")), 0o644)
	before := updateCheckState(t, lib, skill.ID)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	if plan.FromScope == nil || *plan.FromScope != f.claude || plan.CollectionID != skill.CollectionID || plan.Revision != "" || len(plan.Skills) != 1 {
		t.Fatalf("plan = %#v", plan)
	}
	planned := plan.Skills[0]
	wantDiff := library.VersionDiff{Changed: []string{"SKILL.md"}, Added: []string{"scripts/run.sh"}, Deleted: []string{}}
	if planned.Skill.ID != skill.ID || planned.Change != library.PlannedChanged || planned.Diff == nil || !reflect.DeepEqual(*planned.Diff, wantDiff) {
		t.Fatalf("planned skill = %#v", planned)
	}
	if !reflect.DeepEqual(planned.Risks, []library.UpdateRisk{{Kind: library.RiskScriptAdded, Path: "scripts/run.sh"}}) {
		t.Fatalf("risks = %#v", planned.Risks)
	}
	places := map[library.Scope]library.SkillScopeStatus{}
	for _, install := range plan.Installs {
		places[install.Scope] = install.Status
	}
	if want := map[library.Scope]library.SkillScopeStatus{f.codex: library.SkillScopeCurrent, f.project: library.SkillScopeModified}; !reflect.DeepEqual(places, want) {
		t.Fatalf("plan installs = %v; want the other places without the one the edits come from", places)
	}
	file, err := lib.GetUpdatePlanFile(ctx, plan.ID, skill.ID, "SKILL.md")
	if err != nil || string(file.Content) != skillDocument("pdf", "edited in claude") {
		t.Fatalf("GetUpdatePlanFile = %q, %v", file.Content, err)
	}

	result, err := lib.Update(ctx, library.UpdateRequest{
		Plan:     plan.ID,
		Skills:   []library.SkillID{skill.ID},
		Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.codex}, {SkillID: skill.ID, Scope: f.project, Overwrite: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Record == 0 || result.Revision != "" || len(result.Skills) != 1 || !result.Skills[0].Changed || result.Skills[0].PreviousVersionID != skill.VersionID {
		t.Fatalf("Update = %#v", result)
	}
	if len(result.Installs) != 2 || result.Installs[0].Outcome != library.Reinstalled || result.Installs[1].Outcome != library.Reinstalled {
		t.Fatalf("installs = %#v", result.Installs)
	}
	for _, scope := range []library.Scope{f.claude, f.codex, f.project} {
		requireInstalledFolder(t, f.directories[scope], "pdf", "edited in claude")
		if content, err := os.ReadFile(filepath.Join(f.directories[scope], "pdf", "scripts", "run.sh")); err != nil || string(content) != "echo hi\n" {
			t.Fatalf("%v scripts/run.sh = %q, %v", scope, content, err)
		}
	}
	if want := map[library.Scope]library.SkillScopeStatus{f.claude: library.SkillScopeCurrent, f.codex: library.SkillScopeCurrent, f.project: library.SkillScopeCurrent}; !reflect.DeepEqual(f.statuses(t), want) {
		t.Fatalf("statuses = %v; want every place on the new version", f.statuses(t))
	}

	updated, err := lib.GetSkill(ctx, skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.VersionID != result.Skills[0].Skill.VersionID || updated.Revision != skill.Revision {
		t.Fatalf("skill = %#v; want the new version on the revision the edits are based on", updated)
	}
	if after := updateCheckState(t, lib, skill.ID); !reflect.DeepEqual(after, before) {
		t.Fatalf("update check = %#v; want it untouched (%#v)", after, before)
	}
	versions, err := lib.ListVersions(ctx, skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 2 || versions[1].ID != updated.VersionID || versions[1].BasedOn != skill.VersionID || versions[1].Revision != versions[0].Revision || versions[0].BasedOn != 0 {
		t.Fatalf("versions = %#v", versions)
	}
	if diff, err := lib.DiffVersions(ctx, versions[0].ID, versions[1].ID); err != nil || !reflect.DeepEqual(diff, wantDiff) {
		t.Fatalf("DiffVersions = %#v, %v", diff, err)
	}

	history, err := lib.ListUpdateHistory(ctx, library.UpdateHistoryFilter{SkillID: skill.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(history) != 1 || history[0].ID != result.Record || history[0].Kind != library.UpdateRecordUpdate || history[0].FromScope == nil || *history[0].FromScope != f.claude || history[0].Revision != "" {
		t.Fatalf("history = %#v", history)
	}
	if want := []library.RecordedSkill{{SkillID: skill.ID, Name: "pdf", FromVersionID: skill.VersionID, ToVersionID: updated.VersionID}}; !reflect.DeepEqual(history[0].Skills, want) {
		t.Fatalf("recorded skills = %#v", history[0].Skills)
	}

	rollback, err := lib.Rollback(ctx, result.Record)
	if err != nil {
		t.Fatal(err)
	}
	if want := []library.RecordedSkill{{SkillID: skill.ID, Name: "pdf", FromVersionID: updated.VersionID, ToVersionID: skill.VersionID}}; !reflect.DeepEqual(rollback.Skills, want) {
		t.Fatalf("rolled back skills = %#v", rollback.Skills)
	}
	if len(rollback.Installs) != 2 || rollback.Installs[0].Outcome != library.RollbackReinstalled || rollback.Installs[1].Outcome != library.RollbackReinstalled {
		t.Fatalf("rollback installs = %#v; want the places the update reinstalled put back", rollback.Installs)
	}
	requireInstalledFolder(t, f.directories[f.codex], "pdf", "v1")
	requireInstalledFolder(t, f.directories[f.project], "pdf", "v1")
	requireInstalledFolder(t, f.directories[f.claude], "pdf", "edited in claude")
	rolledBack, err := lib.GetSkill(ctx, skill.ID)
	if err != nil || rolledBack.VersionID != skill.VersionID {
		t.Fatalf("skill after rollback = %#v, %v", rolledBack, err)
	}
	if after := updateCheckState(t, lib, skill.ID); !reflect.DeepEqual(after, before) {
		t.Fatalf("update check after rollback = %#v; want it untouched (%#v)", after, before)
	}
	if status := f.statuses(t)[f.claude]; status != library.SkillScopeStale {
		t.Fatalf("place the edits came from = %s; want it left as it was, matching the rolled back version", status)
	}
}

func TestUpdateFromScopeLeavesUncheckedPlacesAndRefusesEditedOnesWithoutConsent(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newScopeEditFixture(t)
	lib, skill := f.lib, f.skill
	writeFile(t, filepath.Join(f.directories[f.project], "pdf", "SKILL.md"), []byte("edited in project"), 0o644)
	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	result, err := lib.Update(ctx, library.UpdateRequest{
		Plan:     plan.ID,
		Skills:   []library.SkillID{skill.ID},
		Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.project}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Installs) != 1 || result.Installs[0].Outcome != library.ReinstallFailed || result.Installs[0].Error.Code != library.AlreadyExists {
		t.Fatalf("installs = %#v; want the edited place refused", result.Installs)
	}
	requireInstalledFolder(t, f.directories[f.codex], "pdf", "v1")
	requireSkillFile(t, f.directories[f.project], "pdf", "edited in project")
	if want := map[library.Scope]library.SkillScopeStatus{f.claude: library.SkillScopeCurrent, f.codex: library.SkillScopeStale, f.project: library.SkillScopeModified}; !reflect.DeepEqual(f.statuses(t), want) {
		t.Fatalf("statuses = %v", f.statuses(t))
	}
	retried, err := lib.RetryUpdateInstalls(ctx, result.Record, []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.codex}})
	if err != nil || len(retried) != 1 || retried[0].Outcome != library.Reinstalled {
		t.Fatalf("RetryUpdateInstalls = %#v, %v", retried, err)
	}
	requireInstalledFolder(t, f.directories[f.codex], "pdf", "edited in claude")
}

func TestUpdateFromScopeWithLocalSource(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	skill, _ := fetchLocalSkill(t, lib, "pdf", "v1")
	claude := library.GlobalScope(library.AgentClaudeCode)
	if err := lib.Install(ctx, skill.ID, claude, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	directory, err := lib.ScopeDirectory(ctx, claude)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(directory, "pdf", "SKILL.md"), []byte(skillDocument("pdf", "edited")), 0o644)
	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Installs) != 0 {
		t.Fatalf("plan installs = %#v; want none besides the place the edits come from", plan.Installs)
	}
	if _, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}}); err != nil {
		t.Fatal(err)
	}
	updated, err := lib.GetSkill(ctx, skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	files := skillFiles(t, lib, updated)
	if len(files) != 1 || string(files[0].Content) != skillDocument("pdf", "edited") {
		t.Fatalf("library files = %#v", files)
	}
}

func TestUpdateFromScopeRechecksTheFolderAndTheRequest(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newScopeEditFixture(t)
	lib, skill := f.lib, f.skill
	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	err = lib.SkipUpdate(ctx, library.SkipRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}})
	requireErrorDetails(t, err, library.InvalidArgument, library.ErrorDetails{Field: "plan"})

	_, err = lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.claude, Overwrite: true}}})
	requireErrorDetails(t, err, library.InvalidArgument, library.ErrorDetails{Field: "installs", SkillID: skill.ID})

	writeFile(t, filepath.Join(f.directories[f.claude], "pdf", "SKILL.md"), []byte(skillDocument("pdf", "edited again")), 0o644)
	_, err = lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}})
	requireErrorDetails(t, err, library.Conflict, library.ErrorDetails{SkillID: skill.ID})

	versions, err := lib.ListVersions(ctx, skill.ID)
	if err != nil || len(versions) != 1 {
		t.Fatalf("versions = %#v, %v; want nothing written", versions, err)
	}
	history, err := lib.ListUpdateHistory(ctx, library.UpdateHistoryFilter{SkillID: skill.ID})
	if err != nil || len(history) != 0 {
		t.Fatalf("history = %#v, %v; want nothing recorded", history, err)
	}
}

// 几个 Agent 共用一个目录时,取内容的文件夹也是它们的,计划里不列,更新时也不能勾。
func TestUpdateFromScopeLeavesOutAgentsSharingTheFolder(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newScopeEditFixture(t)
	lib, skill := f.lib, f.skill
	shared, err := lib.AddAgent(ctx, library.AgentInput{Name: "Shared", GlobalDirectories: []string{"~/.claude/skills"}, ProjectDirectories: []string{".shared/skills"}})
	if err != nil {
		t.Fatal(err)
	}
	sharedScope := library.GlobalScope(shared.Code)
	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	for _, install := range plan.Installs {
		if install.Scope == f.claude || install.Scope == sharedScope {
			t.Fatalf("plan installs = %#v; want neither scope of the shared folder", plan.Installs)
		}
	}
	_, err = lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: sharedScope}}})
	requireErrorDetails(t, err, library.InvalidArgument, library.ErrorDetails{Field: "installs", SkillID: skill.ID})
}

// 一处是指向另一处的符号链接时,两处是同一个文件夹,内容就是这份修改:计划里不把另一处列为被改过,更新时也不能勾。
func TestUpdateFromScopeTreatsPlacesLinkedToTheSameFolderAsOne(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newScopeEditFixture(t)
	lib, skill := f.lib, f.skill
	claudeFolder, codexFolder := filepath.Join(f.directories[f.claude], "pdf"), filepath.Join(f.directories[f.codex], "pdf")
	if err := os.RemoveAll(claudeFolder); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(codexFolder, claudeFolder); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(codexFolder, "SKILL.md"), []byte(skillDocument("pdf", "edited in codex")), 0o644)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	places := map[library.Scope]library.SkillScopeStatus{}
	for _, install := range plan.Installs {
		places[install.Scope] = install.Status
	}
	if want := map[library.Scope]library.SkillScopeStatus{f.project: library.SkillScopeCurrent}; !reflect.DeepEqual(places, want) {
		t.Fatalf("plan installs = %v; want the place linked to the same folder left out", places)
	}
	_, err = lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.codex, Overwrite: true}}})
	requireErrorDetails(t, err, library.InvalidArgument, library.ErrorDetails{Field: "installs", SkillID: skill.ID})

	result, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.project}}})
	if err != nil {
		t.Fatal(err)
	}
	if want := map[library.Scope]library.SkillScopeStatus{f.claude: library.SkillScopeCurrent, f.codex: library.SkillScopeCurrent, f.project: library.SkillScopeCurrent}; !reflect.DeepEqual(f.statuses(t), want) {
		t.Fatalf("statuses = %v; want every place on the new version", f.statuses(t))
	}
	if target, err := os.Readlink(claudeFolder); err != nil || target != codexFolder {
		t.Fatalf("claude folder link = %q, %v; want it left as it was", target, err)
	}
	requireRollbackLeavesTheEditedFolder(t, f, result.Record, codexFolder, "edited in codex")
}

// requireRollbackLeavesTheEditedFolder 回滚一次用目录里的修改更新:只装回那次换过的项目,取内容的那个文件夹原样不动。
func requireRollbackLeavesTheEditedFolder(t *testing.T, f scopeEditFixture, record library.UpdateRecordID, folder, body string) {
	t.Helper()
	rollback, err := f.lib.Rollback(t.Context(), record)
	if err != nil {
		t.Fatal(err)
	}
	if len(rollback.Installs) != 1 || rollback.Installs[0].Scope != f.project || rollback.Installs[0].Outcome != library.RollbackReinstalled {
		t.Fatalf("rollback installs = %#v; want only the project put back", rollback.Installs)
	}
	requireInstalledFolder(t, f.directories[f.project], "pdf", "v1")
	if content, err := os.ReadFile(filepath.Join(folder, "SKILL.md")); err != nil || string(content) != skillDocument("pdf", body) {
		t.Fatalf("folder the edits came from = %q, %v; want it left as it was", content, err)
	}
}

// 符号链接的目标只是大小写不同(macOS 默认的卷不区分大小写):仍是同一个文件夹。区分大小写的文件系统上跳过。
func TestUpdateFromScopeTreatsACaseVariantLinkAsTheSameFolder(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	f := newScopeEditFixture(t)
	lib, skill := f.lib, f.skill
	claudeFolder, codexFolder := filepath.Join(f.directories[f.claude], "pdf"), filepath.Join(f.directories[f.codex], "pdf")
	variant := filepath.Join(filepath.Dir(codexFolder), "PDF")
	if info, err := os.Stat(variant); err != nil || !info.IsDir() {
		t.Skip("the file system is case-sensitive")
	}
	if err := os.RemoveAll(claudeFolder); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(variant, claudeFolder); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(codexFolder, "SKILL.md"), []byte(skillDocument("pdf", "edited in codex")), 0o644)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, f.claude)
	if err != nil {
		t.Fatal(err)
	}
	for _, install := range plan.Installs {
		if install.Scope == f.codex {
			t.Fatalf("plan installs = %#v; want the case-variant folder left out", plan.Installs)
		}
	}
	_, err = lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.codex, Overwrite: true}}})
	requireErrorDetails(t, err, library.InvalidArgument, library.ErrorDetails{Field: "installs", SkillID: skill.ID})
	result, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, Installs: []library.ReinstallRequest{{SkillID: skill.ID, Scope: f.project}}})
	if err != nil {
		t.Fatal(err)
	}
	requireRollbackLeavesTheEditedFolder(t, f, result.Record, codexFolder, "edited in codex")
}

func TestUpdateFromScopeWritesBackLocalSourceAndRollsBack(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claude := library.GlobalScope(library.AgentClaudeCode)
	codex := library.GlobalScope(library.AgentCodex)

	// 从非 Agent 相关的本地文件夹引入技能,装到 Claude Code 和 Codex。
	skill, sourceFolder := fetchLocalSkill(t, lib, "local-doc", "v1")
	for _, scope := range []library.Scope{claude, codex} {
		if err := lib.Install(ctx, skill.ID, scope, library.InstallOptions{}); err != nil {
			t.Fatal(err)
		}
	}

	// 在 Claude Code 目录修改技能,生成更新计划:应识别出本地来源文件夹且状态为 current。
	claudeFolder := filepath.Join(scopeDirectory(t, lib, claude), "local-doc")
	writeFile(t, filepath.Join(claudeFolder, "SKILL.md"), []byte(skillDocument("local-doc", "edited in claude")), 0o644)
	writeFile(t, filepath.Join(claudeFolder, "notes.txt"), []byte("new helper note\n"), 0o644)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	if plan.SourceFolder == nil || plan.SourceFolder.Folder != sourceFolder || plan.SourceFolder.Status != library.LocalSourceCurrent || plan.SourceFolder.RootMissing {
		t.Fatalf("plan.SourceFolder = %#v, want %q current", plan.SourceFolder, sourceFolder)
	}

	// 执行更新并勾选写回本地来源文件夹:库、Codex 与原本地来源文件夹一并同步。
	result, err := lib.Update(ctx, library.UpdateRequest{
		Plan:            plan.ID,
		Skills:          []library.SkillID{skill.ID},
		Installs:        []library.ReinstallRequest{{SkillID: skill.ID, Scope: codex}},
		WriteBackSource: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.SourceWriteBack == nil || result.SourceWriteBack.Folder != sourceFolder || result.SourceWriteBack.Outcome != library.Reinstalled {
		t.Fatalf("SourceWriteBack = %#v, want reinstalled %q", result.SourceWriteBack, sourceFolder)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "SKILL.md")); err != nil || string(got) != skillDocument("local-doc", "edited in claude") {
		t.Fatalf("source folder SKILL.md = %q, %v; want updated content", got, err)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "notes.txt")); err != nil || string(got) != "new helper note\n" {
		t.Fatalf("source folder notes.txt = %q, %v; want written back", got, err)
	}
	requireInstalledFolder(t, scopeDirectory(t, lib, codex), "local-doc", "edited in claude")

	// 此时对本地目录集合做 PlanUpdate:来源文件夹已经同步,无变化。
	recheck, err := lib.PlanUpdate(ctx, skill.CollectionID)
	if err != nil {
		t.Fatal(err)
	}
	if len(recheck.Skills) != 1 || recheck.Skills[0].Change != library.PlannedUnchanged {
		t.Fatalf("PlanUpdate after writeback = %#v, want unchanged", recheck.Skills)
	}

	// 历史记录里能读出本次写回的本地来源文件夹。
	history, err := lib.ListUpdateHistory(ctx, library.UpdateHistoryFilter{SkillID: skill.ID})
	if err != nil || len(history) != 1 || history[0].SourceWriteBack == nil || history[0].SourceWriteBack.Folder != sourceFolder || history[0].SourceWriteBack.Outcome != string(library.Reinstalled) {
		t.Fatalf("history = %#v, %v; want recorded source writeback", history, err)
	}

	// 回滚这次更新:库、Codex 与本地来源文件夹一并退回 v1,新加的 notes.txt 也一并清掉。
	rollback, err := lib.Rollback(ctx, result.Record)
	if err != nil {
		t.Fatal(err)
	}
	if rollback.SourceRollback == nil || rollback.SourceRollback.Folder != sourceFolder || rollback.SourceRollback.Outcome != library.RollbackReinstalled {
		t.Fatalf("SourceRollback = %#v, want RollbackReinstalled", rollback.SourceRollback)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "SKILL.md")); err != nil || string(got) != skillDocument("local-doc", "v1") {
		t.Fatalf("rolled back source SKILL.md = %q, %v; want v1", got, err)
	}
	if _, err := os.Stat(filepath.Join(sourceFolder, "notes.txt")); !os.IsNotExist(err) {
		t.Fatalf("rolled back source notes.txt err = %v; want removed", err)
	}
}

func TestUpdateFromScopeProtectsModifiedLocalSourceAndRollbackRespectsSubsequentEdits(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claude := library.GlobalScope(library.AgentClaudeCode)

	skill, sourceFolder := fetchLocalSkill(t, lib, "local-guard", "v1")
	if err := lib.Install(ctx, skill.ID, claude, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	claudeFolder := filepath.Join(scopeDirectory(t, lib, claude), "local-guard")
	writeFile(t, filepath.Join(claudeFolder, "SKILL.md"), []byte(skillDocument("local-guard", "edited in agent")), 0o644)
	// 本地来源目录里用户也做了未入库的修改。
	writeFile(t, filepath.Join(sourceFolder, "SKILL.md"), []byte(skillDocument("local-guard", "edited in source")), 0o644)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	if plan.SourceFolder == nil || plan.SourceFolder.Status != library.LocalSourceModified || plan.SourceFolder.Diff == nil || !slices.Contains(plan.SourceFolder.Diff.Changed, "SKILL.md") {
		t.Fatalf("plan.SourceFolder = %#v, want modified with diff on SKILL.md", plan.SourceFolder)
	}

	// 不带 OverwriteSource 时拒绝覆盖本地来源目录(库仍成功更新,SourceWriteBack 报 failed)。
	resNoOverwrite, err := lib.Update(ctx, library.UpdateRequest{
		Plan:            plan.ID,
		Skills:          []library.SkillID{skill.ID},
		WriteBackSource: true,
		OverwriteSource: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	if resNoOverwrite.SourceWriteBack == nil || resNoOverwrite.SourceWriteBack.Outcome != library.ReinstallFailed || resNoOverwrite.SourceWriteBack.Error == nil || resNoOverwrite.SourceWriteBack.Error.Code != library.FailedPrecondition {
		t.Fatalf("SourceWriteBack without overwrite = %#v, want failed FailedPrecondition", resNoOverwrite.SourceWriteBack)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "SKILL.md")); err != nil || string(got) != skillDocument("local-guard", "edited in source") {
		t.Fatalf("source SKILL.md was overwritten without consent: %q, %v", got, err)
	}

	// 可经 RetrySourceWriteBack(record, overwrite=true) 对刚才写回失败的本地来源单独重试,成功后将来回滚照常退回它。
	retried, err := lib.RetrySourceWriteBack(ctx, resNoOverwrite.Record, true)
	if err != nil || retried.Outcome != library.Reinstalled {
		t.Fatalf("RetrySourceWriteBack() = %#v, %v; want reinstalled", retried, err)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "SKILL.md")); err != nil || string(got) != skillDocument("local-guard", "edited in agent") {
		t.Fatalf("source SKILL.md after retry = %q, %v; want edited in agent", got, err)
	}

	// 再次在 Agent 目录修改并带 OverwriteSource: true 写回。
	writeFile(t, filepath.Join(claudeFolder, "SKILL.md"), []byte(skillDocument("local-guard", "edited in agent v2")), 0o644)
	plan2, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	resOverwrite, err := lib.Update(ctx, library.UpdateRequest{
		Plan:            plan2.ID,
		Skills:          []library.SkillID{skill.ID},
		WriteBackSource: true,
		OverwriteSource: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if resOverwrite.SourceWriteBack == nil || resOverwrite.SourceWriteBack.Outcome != library.Reinstalled {
		t.Fatalf("SourceWriteBack with overwrite = %#v, want reinstalled", resOverwrite.SourceWriteBack)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "SKILL.md")); err != nil || string(got) != skillDocument("local-guard", "edited in agent v2") {
		t.Fatalf("source SKILL.md = %q, %v; want agent v2", got, err)
	}

	// 写回之后用户在来源目录里又改了内容:回滚时不能覆盖这份后续修改,应返回 RollbackModified。
	writeFile(t, filepath.Join(sourceFolder, "SKILL.md"), []byte(skillDocument("local-guard", "later manual edit")), 0o644)
	rollback, err := lib.Rollback(ctx, resOverwrite.Record)
	if err != nil {
		t.Fatal(err)
	}
	if rollback.SourceRollback == nil || rollback.SourceRollback.Outcome != library.RollbackModified {
		t.Fatalf("SourceRollback = %#v, want RollbackModified", rollback.SourceRollback)
	}
	if got, err := os.ReadFile(filepath.Join(sourceFolder, "SKILL.md")); err != nil || string(got) != skillDocument("local-guard", "later manual edit") {
		t.Fatalf("rollback overwrote later manual edit: %q, %v", got, err)
	}
}

func TestUpdateFromScopeWriteBackAndRollbackPreserveGitRepo(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	home := t.TempDir()
	setTestHome(t, home)
	lib := openTestLibrary(t)
	claude := library.GlobalScope(library.AgentClaudeCode)

	// 独立技能本地 Git 仓库(含 .git 提交历史与被忽略的 .DS_Store)。
	repoDir := filepath.Join(home, "solo-git-skill")
	writeFile(t, filepath.Join(repoDir, "SKILL.md"), []byte(skillDocument("solo-git-skill", "v1")), 0o644)
	writeFile(t, filepath.Join(repoDir, "sub", "old.txt"), []byte("old\n"), 0o644)
	runGit(t, repoDir, "init", "-q")
	runGit(t, repoDir, "add", ".")
	runGit(t, repoDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
	initialHead := gitRevParse(t, repoDir, "HEAD")
	writeFile(t, filepath.Join(repoDir, ".DS_Store"), []byte("finder"), 0o644)

	preview, err := lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: repoDir})
	if err != nil {
		t.Fatal(err)
	}
	skill := fetchSkills(t, lib, preview, []string{"solo-git-skill"})[0]
	if err := lib.Install(ctx, skill.ID, claude, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}

	// 在 Agent 目录修改 SKILL.md、删除 sub/old.txt、新增 scripts/run.sh(可执行),写回来源仓库。
	claudeFolder := filepath.Join(scopeDirectory(t, lib, claude), "solo-git-skill")
	writeFile(t, filepath.Join(claudeFolder, "SKILL.md"), []byte(skillDocument("solo-git-skill", "v2 edited")), 0o644)
	if err := os.RemoveAll(filepath.Join(claudeFolder, "sub")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(claudeFolder, "scripts", "run.sh"), []byte("#!/bin/sh\necho ok\n"), 0o755)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	if plan.SourceFolder == nil || plan.SourceFolder.Folder != repoDir || plan.SourceFolder.Status != library.LocalSourceCurrent {
		t.Fatalf("plan.SourceFolder = %#v, want %q current", plan.SourceFolder, repoDir)
	}
	res, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, WriteBackSource: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.SourceWriteBack == nil || res.SourceWriteBack.Outcome != library.Reinstalled {
		t.Fatalf("SourceWriteBack = %#v, want reinstalled", res.SourceWriteBack)
	}
	// .git 与 .DS_Store 必须完好保留,受管文件同步且旧目录已清理。
	if head := gitRevParse(t, repoDir, "HEAD"); head != initialHead {
		t.Fatalf("git HEAD = %q, want preserved %q", head, initialHead)
	}
	if _, err := os.Stat(filepath.Join(repoDir, ".DS_Store")); err != nil {
		t.Fatalf(".DS_Store lost after writeback: %v", err)
	}
	if _, err := os.Stat(filepath.Join(repoDir, "sub")); !os.IsNotExist(err) {
		t.Fatalf("obsolete sub dir still exists: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repoDir, "SKILL.md")); err != nil || string(got) != skillDocument("solo-git-skill", "v2 edited") {
		t.Fatalf("repo SKILL.md = %q, %v", got, err)
	}

	// 回滚同样保留 .git 并把受管文件退回 v1。
	rollback, err := lib.Rollback(ctx, res.Record)
	if err != nil {
		t.Fatal(err)
	}
	if rollback.SourceRollback == nil || rollback.SourceRollback.Outcome != library.RollbackReinstalled {
		t.Fatalf("SourceRollback = %#v, want RollbackReinstalled", rollback.SourceRollback)
	}
	if head := gitRevParse(t, repoDir, "HEAD"); head != initialHead {
		t.Fatalf("git HEAD after rollback = %q, want preserved %q", head, initialHead)
	}
	if got, err := os.ReadFile(filepath.Join(repoDir, "sub", "old.txt")); err != nil || string(got) != "old\n" {
		t.Fatalf("sub/old.txt after rollback = %q, %v; want restored", got, err)
	}
	if _, err := os.Stat(filepath.Join(repoDir, "scripts")); !os.IsNotExist(err) {
		t.Fatalf("scripts dir still exists after rollback: %v", err)
	}
}

func TestUpdateFromScopeWriteBackRejectsSymlinkLocalSource(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	setTestHome(t, t.TempDir())
	lib := openTestLibrary(t)
	claude := library.GlobalScope(library.AgentClaudeCode)

	skill, sourceFolder := fetchLocalSkill(t, lib, "linked-src", "v1")
	if err := lib.Install(ctx, skill.ID, claude, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}
	// 入库之后用户把本地来源目录换成了指向外部真实目录的符号链接。
	realTarget := t.TempDir()
	writeFile(t, filepath.Join(realTarget, "SKILL.md"), []byte(skillDocument("linked-src", "v1")), 0o644)
	if err := os.RemoveAll(sourceFolder); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realTarget, sourceFolder); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(scopeDirectory(t, lib, claude), "linked-src", "SKILL.md"), []byte(skillDocument("linked-src", "v2")), 0o644)

	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	if plan.SourceFolder == nil || plan.SourceFolder.Status != library.LocalSourceModified {
		t.Fatalf("plan.SourceFolder = %#v, want modified (never auto-checked for symlink)", plan.SourceFolder)
	}
	res, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, WriteBackSource: true, OverwriteSource: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.SourceWriteBack == nil || res.SourceWriteBack.Outcome != library.ReinstallFailed || res.SourceWriteBack.Error == nil || res.SourceWriteBack.Error.Code != library.FailedPrecondition {
		t.Fatalf("SourceWriteBack = %#v, want failed with FailedPrecondition", res.SourceWriteBack)
	}
	if target, err := os.Readlink(sourceFolder); err != nil || target != realTarget {
		t.Fatalf("symlink broken: %q, %v", target, err)
	}
}

func TestUpdateFromScopeWriteBackSingleSkillRootMissingSkillMD(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	home := t.TempDir()
	setTestHome(t, home)
	lib := openTestLibrary(t)
	claude := library.GlobalScope(library.AgentClaudeCode)

	// 父目录是 HOME,因此单技能目录本身就是来源根目录。
	soloDir := filepath.Join(home, "solo-root")
	writeFile(t, filepath.Join(soloDir, "SKILL.md"), []byte(skillDocument("solo-root", "v1")), 0o644)
	preview, err := lib.PreviewFetch(ctx, library.PreviewFetchRequest{Input: soloDir})
	if err != nil {
		t.Fatal(err)
	}
	skill := fetchSkills(t, lib, preview, []string{"solo-root"})[0]
	if err := lib.Install(ctx, skill.ID, claude, library.InstallOptions{}); err != nil {
		t.Fatal(err)
	}

	// 删除根目录里的 SKILL.md(但根目录本身还在),在 Agent 目录修改后计划写回:目标应仍是 soloDir,不能错拼成 soloDir/solo-root。
	if err := os.Remove(filepath.Join(soloDir, "SKILL.md")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(scopeDirectory(t, lib, claude), "solo-root", "SKILL.md"), []byte(skillDocument("solo-root", "v2")), 0o644)
	plan, err := lib.PlanUpdateFromScope(ctx, skill.ID, claude)
	if err != nil {
		t.Fatal(err)
	}
	if plan.SourceFolder == nil || plan.SourceFolder.Folder != soloDir || plan.SourceFolder.Status != library.LocalSourceModified {
		t.Fatalf("plan.SourceFolder = %#v, want %q modified", plan.SourceFolder, soloDir)
	}
	res, err := lib.Update(ctx, library.UpdateRequest{Plan: plan.ID, Skills: []library.SkillID{skill.ID}, WriteBackSource: true, OverwriteSource: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.SourceWriteBack == nil || res.SourceWriteBack.Outcome != library.Reinstalled {
		t.Fatalf("SourceWriteBack = %#v, want reinstalled", res.SourceWriteBack)
	}
	if got, err := os.ReadFile(filepath.Join(soloDir, "SKILL.md")); err != nil || string(got) != skillDocument("solo-root", "v2") {
		t.Fatalf("soloDir/SKILL.md = %q, %v; want restored at root", got, err)
	}
	if _, err := os.Stat(filepath.Join(soloDir, "solo-root")); !os.IsNotExist(err) {
		t.Fatalf("unexpected nested solo-root/solo-root created: %v", err)
	}
}
