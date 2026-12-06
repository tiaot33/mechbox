// 守住 ADR 0010 的默认勾选与写之前的说明：用户没有点头，Agent 用的技能就不变。
import { describe, expect, it } from "vitest";
import {
  AgentCode,
  InstallPlanStatus,
  LocalSourceStatus,
  PlannedChange,
  ScopeKind,
  SkillScopeStatus,
  SourceType,
  UpdateCheckStatus,
  type Candidate,
  type LocalSourceTarget,
  type PlannedSkill,
  type PlannedUnmanagedSkill,
  type Scope,
  type Skill,
  type SkillScopeInspection,
  type UnmanagedSkill,
  type UpdatePlan,
} from "@bindings/internal/library";
import {
  chosenInstallOn,
  copyable,
  copyByDefault,
  copyDefaults,
  copyOverwriteCount,
  copyOverwrites,
  copyPlaceByDefault,
  type CopyPlanned,
  defaultCandidates,
  defaultInstallOn,
  defaultWriteBackSource,
  fetchPlan,
  sameFolderElsewhere,
  defaultSkills,
  detachedBy,
  linkWrites,
  copiesLeft,
  agreedAfter,
  deleteConsent,
  lostEdits,
  staleLinksOf,
  chooseMissing,
  missingChoice,
  missingFolders,
  noInstallChoices,
  noReinstallChoices,
  writeBackNeedsOverwrite,
  overwriteCount,
  overwriting,
  putBackAll,
  toggleInstallOn,
  toggleOverwrite,
  planReinstall,
  reinstallsNothing,
  refreshRequests,
  reinstallTargets,
  toggleFetchGroup,
  updateInstalls,
  updatedByDefault,
} from "./consent";
import { scopeKey } from "./scope";

const claude = AgentCode.AgentClaudeCode;
const codex = AgentCode.AgentCodex;
const global = (agent: AgentCode): Scope => ({ kind: ScopeKind.ScopeGlobal, agent });
const project = (agent: AgentCode, project_id: number): Scope => ({ kind: ScopeKind.ScopeProject, agent, project_id });

function place(skill_id: number, scope: Scope, status: SkillScopeStatus, extra: Partial<SkillScopeInspection> = {}): SkillScopeInspection {
  const where = scope.project_id ? `/p${scope.project_id}/.${scope.agent}` : `/home/.${scope.agent}`;
  return { skill_id, scope, directory: `${where}/skills`, folder: `${where}/skills/s${skill_id}`, direct: true, status, ...extra };
}

function planned(id: number, change: PlannedChange, extra: Partial<PlannedSkill> = {}): PlannedSkill {
  return { skill: { id, name: `s${id}` } as Skill, change, ...extra };
}

function plan(skills: PlannedSkill[], installs: SkillScopeInspection[] = []): UpdatePlan {
  return { id: "plan-1", collection_id: 1, source: {} as UpdatePlan["source"], skills, installs };
}

const nothingChosen = () => noReinstallChoices;

describe("更新计划默认勾哪些技能", () => {
  it("有变化、没跳过的默认勾上", () => {
    const p = plan([planned(1, PlannedChange.PlannedChanged), planned(2, PlannedChange.PlannedUnchanged)]);
    expect([...defaultSkills(p)]).toEqual([1]);
  });

  it("用户改过的技能有变化时不默认勾：勾上才算同意换掉修改", () => {
    const p = plan([planned(1, PlannedChange.PlannedChanged, { edited: true }), planned(2, PlannedChange.PlannedChanged)]);
    expect([...defaultSkills(p)]).toEqual([2]);
  });

  it("跳过的改动不默认勾", () => {
    const p = plan([planned(1, PlannedChange.PlannedChanged, { skipped: true })]);
    expect(defaultSkills(p).size).toBe(0);
  });

  it("来源里已删除的、推测出的改名都不默认勾", () => {
    const p = plan([planned(1, PlannedChange.PlannedDeleted), planned(2, PlannedChange.PlannedDeleted, { renamed_to: "s2-kit" })]);
    expect(defaultSkills(p).size).toBe(0);
  });

  it("从技能发起时只勾这一个，即使集合里还有别的变化", () => {
    const p = plan([planned(1, PlannedChange.PlannedChanged), planned(2, PlannedChange.PlannedChanged)]);
    expect([...defaultSkills(p, [2])]).toEqual([2]);
  });

  it("从技能发起时，这个技能是用户改过的、已删除的或推测改名的，也不默认勾", () => {
    const p = plan([
      planned(1, PlannedChange.PlannedChanged, { edited: true }),
      planned(2, PlannedChange.PlannedDeleted),
      planned(3, PlannedChange.PlannedDeleted, { renamed_to: "s3-kit" }),
    ]);
    expect(defaultSkills(p, [1, 2, 3]).size).toBe(0);
  });
});

describe("不打开更新计划、按默认勾选更新时会更新到哪些", () => {
  type Check = NonNullable<Skill["last_update_check"]>;
  const checked = (check: Partial<Check>, extra: Partial<Skill> = {}) =>
    ({ id: 1, name: "s1", source: { type: SourceType.SourceGit, label: "git.dev.test/a/skills" }, last_update_check: check, ...extra }) as Skill;
  const available = { status: UpdateCheckStatus.UpdateAvailable, pending: true };

  it("有新版本、没跳过的会更新到", () => {
    expect(updatedByDefault(checked(available))).toBe(true);
  });

  it("库里的当前版本带着用户的修改时不会：更新会换掉它，要用户在更新计划里自己勾", () => {
    expect(updatedByDefault(checked(available, { edited: true }))).toBe(false);
  });

  it("跳过的改动、来源里已删除的、推测出的改名都不会", () => {
    expect(updatedByDefault(checked({ status: UpdateCheckStatus.UpdateAvailable, skipped: true }))).toBe(false);
    expect(updatedByDefault(checked({ status: UpdateCheckStatus.UpdateDeleted, pending: true }))).toBe(false);
    expect(updatedByDefault(checked({ status: UpdateCheckStatus.UpdateDeleted, renamed_to: "s1-kit", pending: true }))).toBe(false);
  });

  it("本地目录来源在目录里改过的不算：它不进更新页，只有「重新读取」", () => {
    const local = { ...checked({ status: UpdateCheckStatus.UpdateAvailable }), source: { type: SourceType.SourceLocal, label: "/home/code/x" } } as Skill;
    expect(updatedByDefault(local)).toBe(false);
  });
});

describe("装出去的地方默认勾哪些", () => {
  it("和库里一致或落后的地方默认勾", () => {
    expect(defaultInstallOn(place(1, global(claude), SkillScopeStatus.SkillScopeCurrent))).toBe(true);
    expect(defaultInstallOn(place(1, global(claude), SkillScopeStatus.SkillScopeStale))).toBe(true);
  });

  it("在 app 外更新到作者新版的地方照常勾上：它不是用户的修改", () => {
    expect(defaultInstallOn(place(1, global(claude), SkillScopeStatus.SkillScopeModified, { source_latest: true }))).toBe(true);
  });

  it("用户改过的、文件夹不在了的、项目不在这台机器上的默认不勾", () => {
    expect(defaultInstallOn(place(1, global(claude), SkillScopeStatus.SkillScopeModified))).toBe(false);
    expect(defaultInstallOn(place(1, global(claude), SkillScopeStatus.SkillScopeMissing))).toBe(false);
    expect(defaultInstallOn(place(1, project(claude, 7), SkillScopeStatus.SkillScopeRootMissing))).toBe(false);
  });

  it("弹窗里用户点过的按用户的，按文件夹算(共用一个文件夹的几处一起);没点过的按默认;项目不在这台机器上的点了也不勾", () => {
    const edited = place(1, project(claude, 7), SkillScopeStatus.SkillScopeModified);
    const sameFolder = { ...place(1, project(codex, 7), SkillScopeStatus.SkillScopeModified), folder: edited.folder };
    const current = place(2, global(claude), SkillScopeStatus.SkillScopeCurrent);
    const off = place(3, project(claude, 8), SkillScopeStatus.SkillScopeRootMissing);
    const on = chosenInstallOn([edited, current, off].reduce(toggleInstallOn, noInstallChoices));
    expect([edited, sameFolder, current, off].map(on)).toEqual([true, true, false, false]);
    expect(chosenInstallOn(noInstallChoices)(edited)).toBe(false);
    expect(chosenInstallOn(noInstallChoices)(current)).toBe(true);
    // 再点一次共用文件夹的另一处，一起回到不勾。
    expect(chosenInstallOn(toggleInstallOn(toggleInstallOn(noInstallChoices, edited), sameFolder))(edited)).toBe(false);
  });
});

describe("一次更新要换的地方", () => {
  const installs = [
    place(1, global(claude), SkillScopeStatus.SkillScopeStale),
    place(1, global(codex), SkillScopeStatus.SkillScopeModified),
    place(1, project(claude, 7), SkillScopeStatus.SkillScopeMissing),
    place(1, project(codex, 8), SkillScopeStatus.SkillScopeRootMissing),
    place(2, global(claude), SkillScopeStatus.SkillScopeStale),
  ];
  const p = plan([planned(1, PlannedChange.PlannedChanged), planned(2, PlannedChange.PlannedChanged)], installs);

  it("按默认勾选：只换没改过、还在的地方，不覆盖、不装回去;没勾的技能装出去的地方不动", () => {
    const u = updateInstalls(p, new Set([1]), defaultInstallOn);
    expect(u.requests).toEqual([{ skill_id: 1, scope: global(claude), overwrite: false }]);
    expect(u.keptEdited).toBe(1);
    expect(u.keptMissing).toBe(1);
  });

  it("用户勾上改过的、文件夹不在了的地方才覆盖、才装回去", () => {
    const u = updateInstalls(p, new Set([1]), () => true);
    expect(u.requests).toEqual([
      { skill_id: 1, scope: global(claude), overwrite: false },
      { skill_id: 1, scope: global(codex), overwrite: true },
      { skill_id: 1, scope: project(claude, 7), overwrite: true },
    ]);
    expect(u.keptEdited).toBe(0);
    expect(u.keptMissing).toBe(0);
  });

  it("在 app 外已经是作者新版的地方默认换、不带覆盖，也不算留着用户的修改", () => {
    const latest = plan([planned(1, PlannedChange.PlannedChanged)], [place(1, global(codex), SkillScopeStatus.SkillScopeModified, { source_latest: true })]);
    const u = updateInstalls(latest, new Set([1]), defaultInstallOn);
    expect(u.requests).toEqual([{ skill_id: 1, scope: global(codex), overwrite: false }]);
    expect(u.keptEdited).toBe(0);
    expect(updateInstalls(latest, new Set([1]), () => false).keptEdited).toBe(0);
  });

  it("项目不在这台机器上的地方勾上了也不换", () => {
    const u = updateInstalls(p, new Set([1]), () => true);
    expect(u.requests.some((r) => r.scope.project_id === 8)).toBe(false);
  });
});

describe("本地目录来源的重新读取(目录内容没变)", () => {
  it("只补换落后的地方;用户改过的、文件夹不在了的不动，项目不在这台机器上的不算", () => {
    const r = refreshRequests([
      place(1, global(claude), SkillScopeStatus.SkillScopeStale),
      place(1, global(codex), SkillScopeStatus.SkillScopeModified),
      place(1, project(claude, 7), SkillScopeStatus.SkillScopeMissing),
      place(1, project(codex, 8), SkillScopeStatus.SkillScopeRootMissing),
      place(1, project(claude, 9), SkillScopeStatus.SkillScopeCurrent),
    ]);
    expect(r.requests).toEqual([{ skill_id: 1, scope: global(claude), overwrite: false }]);
    expect(r.keptEdited).toBe(1);
    expect(r.keptMissing).toBe(1);
  });

  it("在 app 外更新到作者新版的一处照常补换，不算进用户改过、保持原样的", () => {
    const r = refreshRequests([place(1, global(codex), SkillScopeStatus.SkillScopeModified, { source_latest: true })]);
    expect(r.requests).toEqual([{ skill_id: 1, scope: global(codex), overwrite: false }]);
    expect(r.keptEdited).toBe(0);
  });
});

describe("重新安装", () => {
  const stale = place(1, global(claude), SkillScopeStatus.SkillScopeStale);
  const modified = place(1, global(codex), SkillScopeStatus.SkillScopeModified);
  const missing = place(2, global(claude), SkillScopeStatus.SkillScopeMissing);
  const current = place(3, global(claude), SkillScopeStatus.SkillScopeCurrent);
  const inspected = [stale, modified, missing, current];

  it("只换不是当前版本的地方;被改过的、文件夹不在了的要问用户", () => {
    const r = reinstallTargets(inspected, false);
    expect(r.targets).toEqual([stale, modified, missing]);
    expect(r.modified).toEqual([modified]);
    expect(r.missing).toEqual([missing]);
  });

  it("什么都不选时：被改过的不覆盖，文件夹不在了的不动", () => {
    const { targets } = reinstallTargets(inspected, false);
    const r = planReinstall(targets, false, nothingChosen());
    expect(r.requests).toEqual([{ skill_id: 1, scope: global(claude), overwrite: false }]);
    expect(r.uninstalls).toEqual([]);
    expect(r.keptModified).toBe(1);
    expect(r.keptMissing).toBe(1);
  });

  it("只剩被改过的、文件夹不在了的，一处都没选要动时什么都不做(确认点不了);有版本落后的照样要做", () => {
    const { targets } = reinstallTargets([modified, missing], false);
    expect(reinstallsNothing(targets, false, nothingChosen())).toBe(true);
    expect(reinstallsNothing(targets, false, toggleOverwrite(noReinstallChoices, modified))).toBe(false);
    expect(reinstallsNothing(targets, false, chooseMissing(noReinstallChoices, missing, "uninstall"))).toBe(false);
    expect(reinstallsNothing(reinstallTargets(inspected, false).targets, false, nothingChosen())).toBe(false);
  });

  it("在 app 外更新到作者新版的那一处，勾上覆盖时照样带覆盖：重新安装是换回库里的版本", () => {
    const latest = place(1, global(codex), SkillScopeStatus.SkillScopeModified, { source_latest: true });
    const r = planReinstall([latest], false, toggleOverwrite(noReinstallChoices, latest));
    expect(r.requests).toEqual([{ skill_id: 1, scope: global(codex), overwrite: true }]);
  });

  it("勾上的被改过的地方才覆盖，选装回去的才装回去", () => {
    const { targets } = reinstallTargets(inspected, false);
    const chosen = chooseMissing(toggleOverwrite(noReinstallChoices, modified), missing, "putBack");
    const r = planReinstall(targets, false, chosen);
    expect(r.requests).toEqual([
      { skill_id: 1, scope: global(claude), overwrite: false },
      { skill_id: 1, scope: global(codex), overwrite: true },
      { skill_id: 2, scope: global(claude), overwrite: true },
    ]);
    expect(r.keptModified).toBe(0);
    expect(r.keptMissing).toBe(0);
  });

  it("文件夹不在了的选卸载：卸载这一处，不装回去", () => {
    const { targets } = reinstallTargets(inspected, false);
    const r = planReinstall(targets, false, chooseMissing(noReinstallChoices, missing, "uninstall"));
    expect(r.uninstalls.map((x) => x.place)).toEqual([missing]);
    expect(r.requests.some((x) => x.skill_id === 2)).toBe(false);
  });

  it("文件夹不在了的选卸载：指向它的旧链接交给技能库一并删掉", () => {
    const gone = { ...missing, stale_links: ["/home/.cursor/skills/s2"] };
    const r = planReinstall([gone], false, chooseMissing(noReinstallChoices, gone, "uninstall"));
    expect(r.uninstalls).toEqual([{ place: gone, consent: { discard_edits: [], delete_links: ["/home/.cursor/skills/s2"] } }]);
  });

  it("只点了一处时，文件夹不在了也直接装回去，不再问", () => {
    const r = reinstallTargets([missing], true);
    expect(r.missing).toEqual([]);
    expect(planReinstall(r.targets, true, nothingChosen()).requests).toEqual([{ skill_id: 2, scope: global(claude), overwrite: true }]);
  });

  it("项目里共用一个文件夹的几处按文件夹勾选、只卸载一次", () => {
    const a = place(4, project(claude, 7), SkillScopeStatus.SkillScopeMissing, { folder: "/p7/.agents/skills/s4" });
    const b = place(4, project(codex, 7), SkillScopeStatus.SkillScopeMissing, { folder: "/p7/.agents/skills/s4" });
    const r = planReinstall([a, b], false, chooseMissing(noReinstallChoices, a, "uninstall"));
    expect(r.uninstalls).toHaveLength(1);
    const m1 = place(5, project(claude, 7), SkillScopeStatus.SkillScopeModified, { folder: "/p7/.agents/skills/s5" });
    const m2 = place(5, project(codex, 7), SkillScopeStatus.SkillScopeModified, { folder: "/p7/.agents/skills/s5" });
    expect(overwriting(toggleOverwrite(noReinstallChoices, m1), m2)).toBe(true);
    expect(planReinstall([m1, m2], false, nothingChosen()).keptModified).toBe(1);
  });

  it("确认框里的选择：文件夹不在了的按文件夹分行、改选一行连同共用文件夹的几处，全部装回去不动被改过的勾选", () => {
    const a = place(4, project(claude, 7), SkillScopeStatus.SkillScopeMissing, { folder: "/p7/.agents/skills/s4" });
    const b = place(4, project(codex, 7), SkillScopeStatus.SkillScopeMissing, { folder: "/p7/.agents/skills/s4" });
    expect(missingFolders([a, missing, b])).toEqual([[a, b], [missing]]);
    expect(missingChoice(noReinstallChoices, a)).toBe("keep");
    expect(missingChoice(chooseMissing(noReinstallChoices, a, "putBack"), b)).toBe("putBack");
    const all = putBackAll(chooseMissing(toggleOverwrite(noReinstallChoices, modified), a, "uninstall"), [a, b, missing]);
    expect([a, b, missing].map((p) => missingChoice(all, p))).toEqual(["putBack", "putBack", "putBack"]);
    expect(overwriting(all, modified)).toBe(true);
    expect(overwriteCount(all)).toBe(1);
    expect(overwriteCount(toggleOverwrite(all, modified))).toBe(0);
  });
});

describe("写之前说明符号链接", () => {
  it("要写的地方本身是符号链接时说出来", () => {
    const linked = place(1, global(claude), SkillScopeStatus.SkillScopeStale, { link_target: "/home/.agents/skills/s1" });
    const plain = place(1, global(codex), SkillScopeStatus.SkillScopeStale);
    expect(linkWrites([linked, plain], () => true).links).toEqual([linked]);
    expect(linkWrites([linked, plain], (p) => p === plain).links).toEqual([]);
  });

  it("别处的链接指着要覆盖或删除的文件夹、而那一处没一起动时，说出来", () => {
    const target = place(1, global(claude), SkillScopeStatus.SkillScopeStale, { linked_by: [global(codex)] });
    expect(detachedBy([target])).toEqual([{ place: target, by: [global(codex)] }]);
    const linker = place(1, global(codex), SkillScopeStatus.SkillScopeStale, { link_target: target.folder });
    expect(detachedBy([target, linker])).toEqual([]);
  });
});

describe("删掉文件夹之前说明会丢的修改", () => {
  it("只列被手动改过的地方;在 app 外更新到作者新版的不算", () => {
    const edited = place(1, global(claude), SkillScopeStatus.SkillScopeModified);
    const current = place(2, global(claude), SkillScopeStatus.SkillScopeCurrent);
    const latest = place(3, global(claude), SkillScopeStatus.SkillScopeModified, { source_latest: true });
    expect(lostEdits([edited, current, latest])).toEqual([edited]);
  });

  it("是符号链接的那一处只删链接，指着的文件夹和修改都还在，不算", () => {
    const link = place(1, global(claude), SkillScopeStatus.SkillScopeModified, { link_target: "/home/.agents/skills/s1" });
    expect(lostEdits([link])).toEqual([]);
  });

  it("共用一个文件夹的几处只算一处", () => {
    const a = place(1, project(claude, 1), SkillScopeStatus.SkillScopeModified);
    const b = { ...place(1, project(codex, 1), SkillScopeStatus.SkillScopeModified), folder: a.folder };
    expect(lostEdits([a, b])).toEqual([a]);
  });

  it("交给技能库放过的就是确认里说过修改会丢的那几个文件夹，和会一并删掉的旧链接", () => {
    const edited = place(1, global(claude), SkillScopeStatus.SkillScopeModified);
    const current = place(2, global(claude), SkillScopeStatus.SkillScopeCurrent, { stale_links: ["/home/.cursor/skills/s2"] });
    const shared = { ...place(1, global(codex), SkillScopeStatus.SkillScopeModified), folder: edited.folder };
    expect(deleteConsent([edited, current, shared])).toEqual({ discard_edits: [edited.folder], delete_links: ["/home/.cursor/skills/s2"] });
  });

  it("确认之后才改过的文件夹、才出现的旧链接，再同意后加进交给技能库的", () => {
    const consent = { discard_edits: ["/a"], delete_links: ["/l1"] };
    expect(agreedAfter(consent, ["/b"], ["/l2"])).toEqual({ discard_edits: ["/a", "/b"], delete_links: ["/l1", "/l2"] });
  });
});

describe("删掉文件夹时一并删掉的旧链接与别的目录里一样的那几份", () => {
  it("旧链接去重、按路径排序", () => {
    const a = place(1, global(claude), SkillScopeStatus.SkillScopeCurrent, { stale_links: ["/home/.cursor/skills/s1"] });
    const b = place(2, global(claude), SkillScopeStatus.SkillScopeCurrent, { stale_links: ["/home/.cursor/skills/s1", "/home/.a/skills/s2"] });
    expect(staleLinksOf([a, b])).toEqual(["/home/.a/skills/s2", "/home/.cursor/skills/s1"]);
  });

  it("别的目录里一样的那几份按文件夹说一次;没有的不说", () => {
    const a = place(1, global(claude), SkillScopeStatus.SkillScopeCurrent, { copies: ["/home/.cursor/skills/s1"] });
    const shared = { ...place(1, global(codex), SkillScopeStatus.SkillScopeCurrent, { copies: ["/home/.cursor/skills/s1"] }), folder: a.folder };
    const none = place(2, global(claude), SkillScopeStatus.SkillScopeCurrent);
    expect(copiesLeft([a, shared, none])).toEqual([{ place: a, copies: ["/home/.cursor/skills/s1"] }]);
  });
});

describe("整批入库的默认勾选", () => {
  const folder = (scope: Scope, extra: Partial<UnmanagedSkill> = {}): UnmanagedSkill => ({ scope, directory: `/${scopeKey(scope)}`, name: "lint", folder: `/${scopeKey(scope)}/lint`, ...extra });
  const planned = (folders: UnmanagedSkill[], extra: Partial<PlannedUnmanagedSkill> = {}): PlannedUnmanagedSkill => ({
    name: "lint",
    folders,
    in_repository: folders.some((f) => f.in_repository),
    in_project_lock: folders.some((f) => f.in_project_lock),
    link_outside: folders.some((f) => f.link_outside),
    ...extra,
  });

  it("入库时一并记下的别处：同一个文件夹在这一条以外的作用域，在这一条里的不再写", () => {
    const link = folder(global(claude), { same_folder: [global(codex), project(codex, 7)] });
    const real = folder(project(codex, 7), { same_folder: [global(claude)] });
    expect(sameFolderElsewhere(planned([link, real]))).toEqual([global(codex)]);
    expect(sameFolderElsewhere(planned([folder(global(claude))]))).toEqual([]);
  });

  it("全局里自己的和项目里团队的内容一样时拆成两条：自己的默认勾上，团队的不勾", () => {
    const mine = folder(global(claude));
    const team = folder(project(claude, 7), { in_project_lock: true });
    const plan = fetchPlan([planned([mine, team])]);
    expect(plan.map((p) => [p.folders, !!p.selected, !!p.in_project_lock])).toEqual([
      [[mine], true, false],
      [[team], false, true],
    ]);
  });

  it("同名冲突时默认勾自己的几条里最近修改的，团队的那份再新也不勾", () => {
    const mine = planned([folder(global(claude))], { conflict: true, modified_at: "2026-10-01T00:00:00Z" });
    const team = planned([folder(project(claude, 7), { in_repository: true })], { conflict: true, modified_at: "2026-10-20T00:00:00Z" });
    expect(fetchPlan([mine, team]).map((p) => !!p.selected)).toEqual([true, false]);
    const older = planned([folder(global(codex))], { conflict: true, modified_at: "2026-09-01T00:00:00Z" });
    expect(fetchPlan([older, mine, team]).map((p) => !!p.selected)).toEqual([false, true, false]);
  });

  it("库里技能在来源里的新版不勾：用更新换上，不用入库;和库里一样的照常勾上", () => {
    const newer = planned([folder(global(claude))], { source_latest_of: 3 });
    const same = planned([folder(global(codex))], { skill_id: 3, version_id: 9 });
    expect(fetchPlan([newer, same]).map((p) => !!p.selected)).toEqual([false, true]);
  });

  it("都是团队的、指向外面的或读不出的都不勾，也不拆", () => {
    const outside = planned([folder(global(claude), { link_outside: true }), folder(global(codex), { link_outside: true })]);
    const broken = planned([folder(global(claude))], { error: { code: "source_invalid", message: "bad" } as PlannedUnmanagedSkill["error"] });
    const plan = fetchPlan([outside, broken]);
    expect(plan).toHaveLength(2);
    expect(plan.map((p) => !!p.selected)).toEqual([false, false]);
  });

  it("组标题上的勾选：一个都没勾时整组勾上，包括默认不接的;有勾上的就整组取消，别的组不动", () => {
    // 第 0、1 条是同一来源的一组，其中第 1 条在项目仓库里(默认不勾);第 2 条在另一组。
    const team = planned([folder(project(claude, 7), { in_repository: true })]);
    const plan = fetchPlan([planned([folder(project(claude, 7))]), team, planned([folder(global(codex))])]);
    const defaults = new Set(plan.flatMap((p, i) => (p.selected ? [i] : [])));
    expect([...defaults]).toEqual([0, 2]);
    const none = toggleFetchGroup(defaults, [0, 1]);
    expect([...none]).toEqual([2]);
    expect([...toggleFetchGroup(none, [0, 1])].sort()).toEqual([0, 1, 2]);
    expect([...defaults]).toEqual([0, 2]);
  });
});

describe("照着另一个 Agent 装", () => {
  it("能装的默认勾上，不覆盖任何文件夹", () => {
    expect(copyByDefault(InstallPlanStatus.InstallReady)).toBe(true);
    expect(copyOverwrites(InstallPlanStatus.InstallReady)).toBe(false);
  });

  it("有不是库装的同名文件夹的默认不勾，勾上才覆盖", () => {
    expect(copyable(InstallPlanStatus.InstallUntracked)).toBe(true);
    expect(copyByDefault(InstallPlanStatus.InstallUntracked)).toBe(false);
    expect(copyOverwrites(InstallPlanStatus.InstallUntracked)).toBe(true);
  });

  const planOf = (skill_id: number, status: InstallPlanStatus) => ({ skill_id, name: `s${skill_id}`, folder: `/f/s${skill_id}`, status });

  it("打开时组安装整组勾上、组员的同名文件夹默认不覆盖;读不出计划的、被占用的、要覆盖的直接安装不勾", () => {
    const entries: [string, CopyPlanned][] = [
      ["g", { members: [planOf(1, InstallPlanStatus.InstallUntracked), planOf(2, InstallPlanStatus.InstallReady)] }],
      ["ready", { plan: planOf(3, InstallPlanStatus.InstallReady) }],
      ["untracked", { plan: planOf(4, InstallPlanStatus.InstallUntracked) }],
      ["occupied", { plan: planOf(5, InstallPlanStatus.InstallOccupied) }],
      ["broken", { error: new Error("unreadable") }],
    ];
    const { checked, overwrite } = copyDefaults(entries);
    expect([...checked].sort()).toEqual(["g", "ready"]);
    expect(overwrite.size).toBe(0);
  });

  it("数出要覆盖几个文件夹：勾上的直接安装，加上勾了覆盖的组安装里的组员", () => {
    const entries = new Map<string, CopyPlanned>([
      ["g", { members: [planOf(1, InstallPlanStatus.InstallUntracked), planOf(2, InstallPlanStatus.InstallUntracked)] }],
      ["untracked", { plan: planOf(4, InstallPlanStatus.InstallUntracked) }],
    ]);
    expect(copyOverwriteCount(entries, new Set(["g"]), new Set())).toBe(0);
    expect(copyOverwriteCount(entries, new Set(["g", "untracked"]), new Set(["g"]))).toBe(3);
  });

  it("从全局的作用域页打开时每一处都默认勾，从项目的作用域页打开时只默认勾这个项目", () => {
    expect([0, 1, 2].map((place) => copyPlaceByDefault(0, place))).toEqual([true, true, true]);
    expect([0, 1, 2].map((place) => copyPlaceByDefault(1, place))).toEqual([false, true, false]);
  });

  it("被另一个技能占用的、组里同名的不能勾", () => {
    for (const status of [InstallPlanStatus.InstallOccupied, InstallPlanStatus.InstallDuplicate]) {
      expect(copyable(status)).toBe(false);
      expect(copyByDefault(status)).toBe(false);
    }
  });
});

describe("defaultCandidates", () => {
  const c = (name: string, extra: Partial<Candidate> = {}) => ({ name, description: "", path: name, ...extra }) as Candidate;

  it("库里已有同名技能的候选不默认勾，但能直接接上无来源技能的候选(matches_skill_id)照常默认勾上", () => {
    const picked = defaultCandidates(
      [c("internal-comms"), c("pdf"), c("helper", { matches_skill_id: 9 }), c("docx", { fetched: 3 })],
      new Set(["internal-comms", "helper", "docx"]),
      false,
    );
    expect([...picked]).toEqual(["pdf", "helper"]);
  });

  it("从新技能提示进来时只勾新技能，库里同名的照样不勾", () => {
    const picked = defaultCandidates([c("a", { new: true }), c("b"), c("x", { new: true })], new Set(["x"]), true);
    expect([...picked]).toEqual(["a"]);
  });
});

describe("本地来源文件夹写回的默认勾选", () => {
  const target = (status: LocalSourceStatus, root_missing = false): LocalSourceTarget => ({ folder: "/home/my-skills/pdf", status, root_missing });

  it("来源文件夹未被另行改过且根目录存在时默认勾上，不需要覆盖同意", () => {
    const cur = target(LocalSourceStatus.LocalSourceCurrent);
    expect(defaultWriteBackSource(cur)).toBe(true);
    expect(writeBackNeedsOverwrite(cur)).toBe(false);
  });

  it("来源文件夹有修改、已不存在或根目录缺失时默认不勾;非 current 勾上时带覆盖同意", () => {
    const modified = target(LocalSourceStatus.LocalSourceModified);
    const missing = target(LocalSourceStatus.LocalSourceMissing);
    const rootMissing = target(LocalSourceStatus.LocalSourceMissing, true);
    expect(defaultWriteBackSource(modified)).toBe(false);
    expect(defaultWriteBackSource(missing)).toBe(false);
    expect(defaultWriteBackSource(rootMissing)).toBe(false);
    expect(defaultWriteBackSource(undefined)).toBe(false);
    expect(writeBackNeedsOverwrite(modified)).toBe(true);
    expect(writeBackNeedsOverwrite(missing)).toBe(true);
  });
});
