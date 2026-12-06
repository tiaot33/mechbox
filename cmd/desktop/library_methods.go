package main

import (
	"context"

	"github.com/tiaot33/mechbox/internal/library"
)

// 本文件把 library.Library 的方法(Close 除外)逐个开放给前端：同名、同签名，原样转发。
// FindUnmanagedSources 例外：它和自动检查更新都要读来源，轮流进行，不同时跑，做完把空闲内存还给系统。
// TestLibraryServiceExposesEveryLibraryMethod 保证 Library 新增方法时这里不会漏。

// settle 处理前端已取消的调用：前端 promise.cancel() 后 ctx 被取消，此时方法若返回错误,
// Wails 运行时会把这个"取消之后的拒绝"报成未处理的 rejection;返回正常结果则会被运行时丢弃。
// 所以调用已取消时吞掉错误、返回零值——前端早已不要这次结果。用法：return settle(s.lib.X(ctx))(ctx)。
func settle[T any](v T, err error) func(context.Context) (T, error) {
	return func(ctx context.Context) (T, error) {
		if err != nil && ctx.Err() != nil {
			var zero T
			return zero, nil
		}
		return v, err
	}
}

// settleErr 是只返回 error 的方法对应的 settle。
func settleErr(ctx context.Context, err error) error {
	if err != nil && ctx.Err() != nil {
		return nil
	}
	return err
}

// ---------- 进库 ----------

func (s *LibraryService) SearchSkills(ctx context.Context, query string) ([]library.SearchSkill, error) {
	return settle(s.lib.SearchSkills(ctx, query))(ctx)
}

func (s *LibraryService) PreviewFetch(ctx context.Context, req library.PreviewFetchRequest) (library.FetchPreview, error) {
	return settle(s.lib.PreviewFetch(ctx, req))(ctx)
}

func (s *LibraryService) ListSourceRefs(ctx context.Context, input string) (library.SourceRefs, error) {
	return settle(s.lib.ListSourceRefs(ctx, input))(ctx)
}

func (s *LibraryService) GetCandidateAudit(ctx context.Context, id library.FetchPreviewID, name string) (*library.SkillAudit, error) {
	return settle(s.lib.GetCandidateAudit(ctx, id, name))(ctx)
}

func (s *LibraryService) Fetch(ctx context.Context, id library.FetchPreviewID, names []string) ([]library.Skill, error) {
	return settle(s.lib.Fetch(ctx, id, names))(ctx)
}

// ---------- 库里的技能 ----------

func (s *LibraryService) ListSkills(ctx context.Context) ([]library.Skill, error) {
	return settle(s.lib.ListSkills(ctx))(ctx)
}

func (s *LibraryService) GetSkill(ctx context.Context, id library.SkillID) (library.Skill, error) {
	return settle(s.lib.GetSkill(ctx, id))(ctx)
}

func (s *LibraryService) GetSkillAudit(ctx context.Context, id library.SkillID) (*library.SkillAudit, error) {
	return settle(s.lib.GetSkillAudit(ctx, id))(ctx)
}

func (s *LibraryService) ListMentions(ctx context.Context, filter library.MentionsFilter) (library.Mentions, error) {
	return settle(s.lib.ListMentions(ctx, filter))(ctx)
}

func (s *LibraryService) JudgeMentions(ctx context.Context, filter library.MentionsFilter) (library.JudgeMentionsResult, error) {
	return settle(s.lib.JudgeMentions(ctx, filter))(ctx)
}

func (s *LibraryService) GetSkillMentions(ctx context.Context, id library.SkillID) (library.SkillMentions, error) {
	return settle(s.lib.GetSkillMentions(ctx, id))(ctx)
}

func (s *LibraryService) JudgeSkillMentions(ctx context.Context, id library.SkillID) (library.JudgeMentionsResult, error) {
	return settle(s.lib.JudgeSkillMentions(ctx, id))(ctx)
}

func (s *LibraryService) ListMissingMentions(ctx context.Context) ([]library.MissingMention, error) {
	return settle(s.lib.ListMissingMentions(ctx))(ctx)
}

func (s *LibraryService) ListLostMentions(ctx context.Context, gone []library.SkillInScope) ([]library.MissingMention, error) {
	return settle(s.lib.ListLostMentions(ctx, gone))(ctx)
}

func (s *LibraryService) RemoveSkill(ctx context.Context, id library.SkillID, opts library.RemoveSkillOptions) error {
	return settleErr(ctx, s.lib.RemoveSkill(ctx, id, opts))
}

func (s *LibraryService) RemoveSkills(ctx context.Context, ids []library.SkillID, opts library.RemoveSkillOptions) error {
	return settleErr(ctx, s.lib.RemoveSkills(ctx, ids, opts))
}

func (s *LibraryService) SetSkillNote(ctx context.Context, id library.SkillID, note string) error {
	return settleErr(ctx, s.lib.SetSkillNote(ctx, id, note))
}

func (s *LibraryService) TranslateDescription(ctx context.Context, id library.SkillID, language string) (string, error) {
	return settle(s.lib.TranslateDescription(ctx, id, language))(ctx)
}

func (s *LibraryService) TranslateVersionFile(ctx context.Context, id library.VersionID, path, language string) (string, error) {
	return settle(s.lib.TranslateVersionFile(ctx, id, path, language))(ctx)
}

func (s *LibraryService) TranslateDescriptions(ctx context.Context, language string, ids []library.SkillID) (library.TranslateDescriptionsResult, error) {
	return settle(s.lib.TranslateDescriptions(ctx, language, ids))(ctx)
}

// ---------- 更新 ----------

func (s *LibraryService) CheckUpdates(ctx context.Context, collections []library.CollectionID) ([]library.CollectionUpdateCheck, error) {
	return settle(s.lib.CheckUpdates(ctx, collections))(ctx)
}

func (s *LibraryService) PlanUpdate(ctx context.Context, id library.CollectionID) (library.UpdatePlan, error) {
	return settle(s.lib.PlanUpdate(ctx, id))(ctx)
}

func (s *LibraryService) PlanUpdateFromScope(ctx context.Context, skill library.SkillID, scope library.Scope) (library.UpdatePlan, error) {
	return settle(s.lib.PlanUpdateFromScope(ctx, skill, scope))(ctx)
}

func (s *LibraryService) GetUpdatePlanFile(ctx context.Context, plan library.UpdatePlanID, skill library.SkillID, path string) (library.File, error) {
	return settle(s.lib.GetUpdatePlanFile(ctx, plan, skill, path))(ctx)
}

func (s *LibraryService) SkipUpdate(ctx context.Context, req library.SkipRequest) error {
	return settleErr(ctx, s.lib.SkipUpdate(ctx, req))
}

func (s *LibraryService) RejectRename(ctx context.Context, plan library.UpdatePlanID, skill library.SkillID) error {
	return settleErr(ctx, s.lib.RejectRename(ctx, plan, skill))
}

func (s *LibraryService) KeepDeletedSkill(ctx context.Context, id library.SkillID) (library.Skill, error) {
	return settle(s.lib.KeepDeletedSkill(ctx, id))(ctx)
}

func (s *LibraryService) Update(ctx context.Context, req library.UpdateRequest) (library.UpdateResult, error) {
	return settle(s.lib.Update(ctx, req))(ctx)
}

func (s *LibraryService) RetryUpdateInstalls(ctx context.Context, id library.UpdateRecordID, installs []library.ReinstallRequest) ([]library.ReinstallResult, error) {
	return settle(s.lib.RetryUpdateInstalls(ctx, id, installs))(ctx)
}

func (s *LibraryService) RetrySourceWriteBack(ctx context.Context, id library.UpdateRecordID, overwrite bool) (library.SourceWriteBackResult, error) {
	return settle(s.lib.RetrySourceWriteBack(ctx, id, overwrite))(ctx)
}

func (s *LibraryService) ListUpdateHistory(ctx context.Context, filter library.UpdateHistoryFilter) ([]library.UpdateRecord, error) {
	return settle(s.lib.ListUpdateHistory(ctx, filter))(ctx)
}

func (s *LibraryService) Rollback(ctx context.Context, id library.UpdateRecordID) (library.RollbackResult, error) {
	return settle(s.lib.Rollback(ctx, id))(ctx)
}

// ---------- 版本历史 ----------

func (s *LibraryService) ListVersions(ctx context.Context, id library.SkillID) ([]library.SkillVersion, error) {
	return settle(s.lib.ListVersions(ctx, id))(ctx)
}

func (s *LibraryService) GetVersion(ctx context.Context, id library.VersionID) (library.SkillVersion, error) {
	return settle(s.lib.GetVersion(ctx, id))(ctx)
}

func (s *LibraryService) ListVersionFiles(ctx context.Context, id library.VersionID) ([]library.FileMetadata, error) {
	return settle(s.lib.ListVersionFiles(ctx, id))(ctx)
}

func (s *LibraryService) GetVersionFile(ctx context.Context, id library.VersionID, path string) (library.File, error) {
	return settle(s.lib.GetVersionFile(ctx, id, path))(ctx)
}

func (s *LibraryService) DiffVersions(ctx context.Context, from, to library.VersionID) (library.VersionDiff, error) {
	return settle(s.lib.DiffVersions(ctx, from, to))(ctx)
}

// ---------- 整理:集合与分组 ----------

func (s *LibraryService) MarkNotInterested(ctx context.Context, id library.CollectionID, names []string) error {
	return settleErr(ctx, s.lib.MarkNotInterested(ctx, id, names))
}

func (s *LibraryService) ListCollections(ctx context.Context) ([]library.Collection, error) {
	return settle(s.lib.ListCollections(ctx))(ctx)
}

func (s *LibraryService) ReorderCollections(ctx context.Context, ids []library.CollectionID) error {
	return settleErr(ctx, s.lib.ReorderCollections(ctx, ids))
}

func (s *LibraryService) CreateGroup(ctx context.Context, name string) (library.Group, error) {
	return settle(s.lib.CreateGroup(ctx, name))(ctx)
}

func (s *LibraryService) ListGroups(ctx context.Context) ([]library.Group, error) {
	return settle(s.lib.ListGroups(ctx))(ctx)
}

func (s *LibraryService) ReorderGroups(ctx context.Context, ids []library.GroupID) error {
	return settleErr(ctx, s.lib.ReorderGroups(ctx, ids))
}

func (s *LibraryService) RenameGroup(ctx context.Context, id library.GroupID, name string) (library.Group, error) {
	return settle(s.lib.RenameGroup(ctx, id, name))(ctx)
}

func (s *LibraryService) DeleteGroup(ctx context.Context, id library.GroupID, opts library.DeleteGroupOptions) error {
	return settleErr(ctx, s.lib.DeleteGroup(ctx, id, opts))
}

func (s *LibraryService) AddSkillToGroup(ctx context.Context, groupID library.GroupID, skillID library.SkillID) ([]library.GroupMemberResult, error) {
	return settle(s.lib.AddSkillToGroup(ctx, groupID, skillID))(ctx)
}

func (s *LibraryService) RemoveSkillFromGroup(ctx context.Context, groupID library.GroupID, skillID library.SkillID, opts library.RemoveFromGroupOptions) error {
	return settleErr(ctx, s.lib.RemoveSkillFromGroup(ctx, groupID, skillID, opts))
}

func (s *LibraryService) RemoveSkillsFromGroup(ctx context.Context, groupID library.GroupID, skillIDs []library.SkillID, opts library.RemoveFromGroupOptions) error {
	return settleErr(ctx, s.lib.RemoveSkillsFromGroup(ctx, groupID, skillIDs, opts))
}

// ---------- 项目与 Scope ----------

func (s *LibraryService) ListAgents(ctx context.Context) ([]library.Agent, error) {
	return settle(s.lib.ListAgents(ctx))(ctx)
}

func (s *LibraryService) ListAgentPool(ctx context.Context) ([]library.Agent, error) {
	return settle(s.lib.ListAgentPool(ctx))(ctx)
}

func (s *LibraryService) AddAgentsFromPool(ctx context.Context, codes []library.AgentCode) ([]library.Agent, error) {
	return settle(s.lib.AddAgentsFromPool(ctx, codes))(ctx)
}

func (s *LibraryService) ApplyDetectedAgents(ctx context.Context) ([]library.Agent, error) {
	return settle(s.lib.ApplyDetectedAgents(ctx))(ctx)
}

func (s *LibraryService) AddAgent(ctx context.Context, agent library.AgentInput) (library.Agent, error) {
	return settle(s.lib.AddAgent(ctx, agent))(ctx)
}

func (s *LibraryService) EditAgent(ctx context.Context, code library.AgentCode, agent library.AgentInput, opts library.EditAgentOptions) (library.EditAgentResult, error) {
	return settle(s.lib.EditAgent(ctx, code, agent, opts))(ctx)
}

func (s *LibraryService) DeleteAgent(ctx context.Context, code library.AgentCode, opts library.DeleteAgentOptions) (library.DeleteAgentResult, error) {
	return settle(s.lib.DeleteAgent(ctx, code, opts))(ctx)
}

func (s *LibraryService) ListAgentDefaults(ctx context.Context) ([]library.Agent, error) {
	return settle(s.lib.ListAgentDefaults(ctx))(ctx)
}

func (s *LibraryService) PlanResetAgents(ctx context.Context) (library.ResetAgentsPlan, error) {
	return settle(s.lib.PlanResetAgents(ctx))(ctx)
}

func (s *LibraryService) ResetAgents(ctx context.Context, opts library.ResetAgentsOptions) (library.ResetAgentsResult, error) {
	return settle(s.lib.ResetAgents(ctx, opts))(ctx)
}

func (s *LibraryService) RegisterProject(ctx context.Context, path string) (library.RegisteredProject, error) {
	return settle(s.lib.RegisterProject(ctx, path))(ctx)
}

func (s *LibraryService) ListRegisteredProjects(ctx context.Context) ([]library.RegisteredProject, error) {
	return settle(s.lib.ListRegisteredProjects(ctx))(ctx)
}

func (s *LibraryService) RelocateProject(ctx context.Context, id library.ProjectID, path string) (library.RegisteredProject, error) {
	return settle(s.lib.RelocateProject(ctx, id, path))(ctx)
}

func (s *LibraryService) UnregisterProject(ctx context.Context, id library.ProjectID, opts library.UnregisterProjectOptions) error {
	return settleErr(ctx, s.lib.UnregisterProject(ctx, id, opts))
}

func (s *LibraryService) ScopeDirectory(ctx context.Context, scope library.Scope) (string, error) {
	return settle(s.lib.ScopeDirectory(ctx, scope))(ctx)
}

func (s *LibraryService) HomeDirectory() string {
	return s.lib.HomeDirectory()
}

func (s *LibraryService) HomeFoldsCase() bool {
	return s.lib.HomeFoldsCase()
}

func (s *LibraryService) ListWSLDistros(ctx context.Context) ([]string, error) {
	return settle(s.lib.ListWSLDistros(ctx))(ctx)
}

func (s *LibraryService) WSLDistro(ctx context.Context) (string, error) {
	return settle(s.lib.WSLDistro(ctx))(ctx)
}

func (s *LibraryService) SetWSLDistro(ctx context.Context, distro string) error {
	return settleErr(ctx, s.lib.SetWSLDistro(ctx, distro))
}

// ---------- 安装、卸载与重新安装 ----------

func (s *LibraryService) PlanInstall(ctx context.Context, id library.SkillID, scope library.Scope) (library.InstallPlan, error) {
	return settle(s.lib.PlanInstall(ctx, id, scope))(ctx)
}

func (s *LibraryService) Install(ctx context.Context, id library.SkillID, scope library.Scope, opts library.InstallOptions) error {
	return settleErr(ctx, s.lib.Install(ctx, id, scope, opts))
}

func (s *LibraryService) Uninstall(ctx context.Context, id library.SkillID, scope library.Scope, opts library.UninstallOptions) error {
	return settleErr(ctx, s.lib.Uninstall(ctx, id, scope, opts))
}

func (s *LibraryService) UninstallSkills(ctx context.Context, places []library.SkillInScope, opts library.UninstallOptions) error {
	return settleErr(ctx, s.lib.UninstallSkills(ctx, places, opts))
}

func (s *LibraryService) PlanGroupInstall(ctx context.Context, groupID library.GroupID, scope library.Scope) (library.GroupInstallPlan, error) {
	return settle(s.lib.PlanGroupInstall(ctx, groupID, scope))(ctx)
}

func (s *LibraryService) InstallGroup(ctx context.Context, groupID library.GroupID, scope library.Scope, opts library.InstallOptions) ([]library.GroupMemberResult, error) {
	return settle(s.lib.InstallGroup(ctx, groupID, scope, opts))(ctx)
}

func (s *LibraryService) UninstallGroup(ctx context.Context, groupID library.GroupID, scope library.Scope, opts library.UninstallOptions) error {
	return settleErr(ctx, s.lib.UninstallGroup(ctx, groupID, scope, opts))
}

func (s *LibraryService) UninstallGroupFrom(ctx context.Context, groupID library.GroupID, scopes []library.Scope, opts library.UninstallOptions) error {
	return settleErr(ctx, s.lib.UninstallGroupFrom(ctx, groupID, scopes, opts))
}

func (s *LibraryService) ListGroupInstalls(ctx context.Context) ([]library.GroupInstall, error) {
	return settle(s.lib.ListGroupInstalls(ctx))(ctx)
}

func (s *LibraryService) ListSkillScopes(ctx context.Context, filter library.SkillScopeFilter) ([]library.SkillScope, error) {
	return settle(s.lib.ListSkillScopes(ctx, filter))(ctx)
}

func (s *LibraryService) InspectSkillScopes(ctx context.Context, filter library.SkillScopeFilter) ([]library.SkillScopeInspection, error) {
	return settle(s.lib.InspectSkillScopes(ctx, filter))(ctx)
}

func (s *LibraryService) ListUnmanagedSkills(ctx context.Context) ([]library.UnmanagedSkill, error) {
	return settle(s.lib.ListUnmanagedSkills(ctx))(ctx)
}

func (s *LibraryService) FetchUnmanaged(ctx context.Context, req library.FetchUnmanagedRequest) (library.FetchUnmanagedResult, error) {
	return settle(s.lib.FetchUnmanaged(ctx, req))(ctx)
}

func (s *LibraryService) AttachSource(ctx context.Context, req library.AttachSourceRequest) (library.Skill, error) {
	return settle(s.lib.AttachSource(ctx, req))(ctx)
}

func (s *LibraryService) FindSkillSources(ctx context.Context, id library.SkillID) (candidates []library.SkillSourceCandidate, err error) {
	s.reads.take(ctx, func() { candidates, err = s.lib.FindSkillSources(ctx, id) })
	return settle(candidates, err)(ctx)
}

func (s *LibraryService) PlanFetchUnmanaged(ctx context.Context, req library.PlanFetchUnmanagedRequest) ([]library.PlannedUnmanagedSkill, error) {
	return settle(s.lib.PlanFetchUnmanaged(ctx, req))(ctx)
}

func (s *LibraryService) FindUnmanagedSources(ctx context.Context, req library.FindUnmanagedSourcesRequest) (found []library.FoundUnmanagedSource, err error) {
	s.reads.take(ctx, func() { found, err = s.lib.FindUnmanagedSources(ctx, req) })
	return settle(found, err)(ctx)
}

func (s *LibraryService) FetchUnmanagedSkills(ctx context.Context, req library.FetchUnmanagedSkillsRequest) ([]library.FetchedUnmanagedSkill, error) {
	return settle(s.lib.FetchUnmanagedSkills(ctx, req))(ctx)
}

func (s *LibraryService) ListSameNameSkills(ctx context.Context) ([]library.SameNameSkill, error) {
	return settle(s.lib.ListSameNameSkills(ctx))(ctx)
}

func (s *LibraryService) Reinstall(ctx context.Context, requests []library.ReinstallRequest) ([]library.ReinstallResult, error) {
	return settle(s.lib.Reinstall(ctx, requests))(ctx)
}

// ---------- GitHub、AI 与同步 ----------

func (s *LibraryService) AppSettings(ctx context.Context) (map[string]string, error) {
	return settle(s.lib.AppSettings(ctx))(ctx)
}

func (s *LibraryService) SetAppSettings(ctx context.Context, settings map[string]string) error {
	return settleErr(ctx, s.lib.SetAppSettings(ctx, settings))
}

func (s *LibraryService) GitHubToken(ctx context.Context) (string, error) {
	return settle(s.lib.GitHubToken(ctx))(ctx)
}

func (s *LibraryService) SetGitHubToken(ctx context.Context, token string) error {
	return settleErr(ctx, s.lib.SetGitHubToken(ctx, token))
}

func (s *LibraryService) AISettings(ctx context.Context) (library.AISettings, error) {
	return settle(s.lib.AISettings(ctx))(ctx)
}

func (s *LibraryService) SetAISettings(ctx context.Context, settings library.AISettings) error {
	return settleErr(ctx, s.lib.SetAISettings(ctx, settings))
}

func (s *LibraryService) TestAISettings(ctx context.Context, settings library.AISettings) error {
	return settleErr(ctx, s.lib.TestAISettings(ctx, settings))
}

func (s *LibraryService) ProxySettings(ctx context.Context) (library.ProxySettings, error) {
	return settle(s.lib.ProxySettings(ctx))(ctx)
}

func (s *LibraryService) SetProxySettings(ctx context.Context, settings library.ProxySettings) error {
	return settleErr(ctx, s.lib.SetProxySettings(ctx, settings))
}

func (s *LibraryService) SystemProxy(ctx context.Context) (library.SystemProxy, error) {
	return settle(s.lib.SystemProxy(ctx))(ctx)
}

func (s *LibraryService) GitHubMirror(ctx context.Context) (bool, error) {
	return settle(s.lib.GitHubMirror(ctx))(ctx)
}

func (s *LibraryService) SetGitHubMirror(ctx context.Context, on bool) error {
	return settleErr(ctx, s.lib.SetGitHubMirror(ctx, on))
}

func (s *LibraryService) SyncSettings(ctx context.Context) (library.SyncSettings, error) {
	return settle(s.lib.SyncSettings(ctx))(ctx)
}

// SetSyncSettings 存好以后让自动推送按新设置重新判断要不要推送，不再等上次失败后的重试间隔。
func (s *LibraryService) SetSyncSettings(ctx context.Context, settings library.SyncSettings) error {
	err := s.lib.SetSyncSettings(ctx, settings)
	if err == nil {
		s.pushes.syncSettingsChanged()
	}
	return settleErr(ctx, err)
}

func (s *LibraryService) SyncStatus(ctx context.Context) (library.SyncStatus, error) {
	return settle(s.lib.SyncStatus(ctx))(ctx)
}

// SyncPush 推送后让自动推送记下这次出的问题(或清掉上次的):手动推送和自动推送共用一份提示。
func (s *LibraryService) SyncPush(ctx context.Context) (library.SyncPushResult, error) {
	result, err := s.lib.SyncPush(ctx)
	if ctx.Err() == nil {
		s.pushes.record(result, err)
	}
	return settle(result, err)(ctx)
}

func (s *LibraryService) ListSyncBackups(ctx context.Context) ([]library.SyncBackup, error) {
	return settle(s.lib.ListSyncBackups(ctx))(ctx)
}

func (s *LibraryService) PlanSyncPull(ctx context.Context, backup library.SyncBackupID) (library.SyncPullPlan, error) {
	return settle(s.lib.PlanSyncPull(ctx, backup))(ctx)
}

// SyncPull 拉回后重新读出应用设置并立即生效:拉回的库带着推送那台机器的设置。
func (s *LibraryService) SyncPull(ctx context.Context, backup library.SyncBackupID) error {
	err := s.lib.SyncPull(ctx, backup)
	if err == nil {
		s.settings.reload(context.WithoutCancel(ctx))
	}
	return settleErr(ctx, err)
}
