// 同名：同一个 Agent 的全局和项目里同名时的后果，同一个作用域两个目录里同名，同一层的别处同名不同内容的几份。
import { describe, expect, it } from "vitest";
import {
  SameNamePairKind,
  SameNameRule,
  ScopeKind,
  SkillScopeStatus,
  type Agent,
  type PlannedUnmanagedSkill,
  type SameNameFolder,
  type SameNameSkill,
  type UnmanagedSkill,
} from "@bindings/internal/library";
import type { Snapshot } from "./library";
import { duplicateGlobalNote, sameNameCopies, sameNameNote, sameNameScopes, skillSameNameNote } from "./same-name";
import type { SkillScopeInspection } from "@bindings/internal/library";

const snapshot = (s: Partial<Snapshot>) =>
  ({ collections: [], groups: [], skills: [], skillScopes: [], unmanaged: [], agents: [], projects: [], info: { home_dir: "/home" }, ...s }) as unknown as Snapshot;
const agent = (code: string, projectDir: string) => ({ code, name: code, project_directories: [projectDir], detected: true }) as Agent;
const where = (agent: string, project_id?: number) =>
  project_id ? { kind: ScopeKind.ScopeProject, agent, project_id } : { kind: ScopeKind.ScopeGlobal, agent };
// globalAndProject 是同一个 Agent 的全局和一个项目里同名的一对:first 是全局的,second 是项目里的。
const globalAndProject = (agent: string, project_id: number, name: string, global: Partial<SameNameFolder>, local: Partial<SameNameFolder>): SameNameSkill => ({
  kind: SameNamePairKind.SameNameGlobalAndProject,
  name,
  first: { scope: where(agent, undefined), directory: "", folder: "", ...global } as SameNameFolder,
  second: { scope: where(agent, project_id), directory: "", folder: "", ...local } as SameNameFolder,
});
const unmanaged = (name: string, agent: string, project_id?: number) => ({ name, folder: name, scope: where(agent, project_id) }) as UnmanagedSkill;

describe("sameNameNote", () => {
  it("全局那一份是和库里一样、不是 app 装的副本时，不说不在技能库里", () => {
    const pair = globalAndProject("claude-code", 1, "x", { folder: "/home/.claude/skills/x" }, { folder: "/home/proj/.claude/skills/x" });
    const base = {
      agents: [{ ...agent("claude-code", ".claude/skills"), same_name: SameNameRule.SameNameUnknown }],
      projects: [{ id: 1, name: "proj", path: "/home/proj" }] as Snapshot["projects"],
      sameName: [pair],
    };
    const copy = { ...unmanaged("x", "claude-code"), folder: pair.first.folder, skill_id: 3, version_id: 1 };
    expect(sameNameNote(snapshot({ ...base, unmanaged: [copy] } as Partial<Snapshot>), "claude-code@1", pair.second.folder)?.text).toBe(
      "全局也有同名的 x（和库里的一样、不是 app 装的）",
    );
    expect(sameNameNote(snapshot({ ...base, unmanaged: [{ ...copy, skill_id: undefined }] } as Partial<Snapshot>), "claude-code@1", pair.second.folder)?.text).toBe(
      "全局也有同名的 x（不在技能库里）",
    );
  });
});

describe("同一个作用域两个目录里同名", () => {
  // Cursor 全局读 ~/.agents/skills 和 ~/.cursor/skills,两个目录里各有一个不同的 foo;Codex 只读 ~/.agents/skills,没有这一对。
  const pair = {
    kind: SameNamePairKind.SameNameTwoDirectories,
    name: "foo",
    first: { scope: where("cursor"), directory: "/home/.agents/skills", folder: "/home/.agents/skills/foo", skill_id: 4 },
    second: { scope: where("cursor"), directory: "/home/.cursor/skills", folder: "/home/.cursor/skills/foo" },
  } as SameNameSkill;
  const s = snapshot({
    agents: [
      { code: "codex", name: "Codex", global_directories: ["/home/.agents/skills"], project_directories: [".agents/skills"] },
      { code: "cursor", name: "Cursor", global_directories: ["/home/.agents/skills", "/home/.cursor/skills"], project_directories: [".agents/skills"] },
    ] as Agent[],
    agentsShown: {},
    sameName: [pair],
  } as Partial<Snapshot>);

  it("两份都标同名，只说同名、不说哪个生效，悬停写出另一处的文件夹", () => {
    expect(sameNameNote(s, "cursor@0", pair.first.folder)).toEqual({
      text: "这个 Agent 的另一个技能目录里也有同名的 foo（不在技能库里）",
      title: "另一处的文件夹：~/.cursor/skills/foo",
    });
    expect(sameNameNote(s, "cursor@0", pair.second.folder)?.title).toBe("另一处的文件夹：~/.agents/skills/foo");
    expect(sameNameNote(s, "codex@0", pair.first.folder)).toBeUndefined();
  });

  it("技能库页一行上写出是哪个作用域", () => {
    expect(skillSameNameNote(s, 4)?.text).toBe("Cursor · 全局 的两个技能目录里都有同名的 foo（库装的；不在技能库里）");
  });

  it("只因共用目录被动算出已装、又被关掉显示的 Agent 的不说", () => {
    const passive = {
      ...s,
      agentsShown: { cursor: false },
      skillScopes: [{ skill_id: 4, scope: where("cursor"), shared_only: true } as SkillScopeInspection],
    } as Snapshot;
    expect(skillSameNameNote(passive, 4)).toBeUndefined();
    const own = { ...passive, skillScopes: [{ skill_id: 4, scope: where("cursor") } as SkillScopeInspection] } as Snapshot;
    expect(skillSameNameNote(own, 4)).toBeDefined();
  });
});

describe("合成一处的几个 Agent 规则不同", () => {
  // Cline、Codex 目录都只读 .agents/skills,合成一处，代表是代码排序靠前、没有已知规则的 Cline。
  const both = (agent: string) => globalAndProject(agent, 1, "x", { folder: "/home/.agents/skills/x", skill_id: 4 }, { folder: "/home/web/.agents/skills/x", skill_id: 5 });
  const s = snapshot({
    agents: [
      { ...agent("cline", ".agents/skills"), name: "Cline", global_directories: ["/home/.agents/skills"], same_name: SameNameRule.SameNameUnknown },
      { ...agent("codex", ".agents/skills"), name: "Codex", global_directories: ["/home/.agents/skills"], same_name: SameNameRule.SameNameBothShown },
    ],
    projects: [{ id: 1, name: "web-app", path: "/home/web" }] as Snapshot["projects"],
    sameName: [both("cline"), both("codex")],
  } as Partial<Snapshot>);
  it("作用域页按各 Agent 自己的规则写，代表没有已知规则时 Codex 的规则不丢", () => {
    expect(sameNameNote(s, "cline@1", "/home/web/.agents/skills/x")?.text).toBe("全局也有 x（库装的），Codex 里两份都会出现");
    expect(sameNameNote(s, "cline@0", "/home/.agents/skills/x")?.text).toBe("项目「web-app」里也有 x，Codex 在那里两份都会出现");
  });
  it("技能库页同一对只写一句，主语只写持有这条规则的 Agent", () => {
    expect(skillSameNameNote(s, 4)?.text).toBe("Codex 的全局（库装的）和项目「web-app」（库装的）里都有 x：Codex 在「web-app」里两份都会出现");
  });
});

describe("skillSameNameNote", () => {
  it("库里两个不同的同名技能分别装在全局和项目里时，这一对只说一次：哪两处、后果", () => {
    const pair = globalAndProject("codex", 1, "docs", { folder: "/home/.codex/skills/docs", skill_id: 4 }, { folder: "/home/web/.agents/skills/docs", skill_id: 5 });
    const s = snapshot({
      agents: [{ ...agent("codex", ".agents/skills"), name: "Codex", same_name: SameNameRule.SameNameBothShown }],
      projects: [{ id: 1, name: "web-app", path: "/home/web" }] as Snapshot["projects"],
      sameName: [pair, pair],
    } as Partial<Snapshot>);
    const note = skillSameNameNote(s, 4);
    expect(note?.text).toBe("Codex 的全局（库装的）和项目「web-app」（库装的）里都有 docs：Codex 在「web-app」里两份都会出现");
    expect(note?.title).toBe(note?.text);
    expect(skillSameNameNote(s, 6)).toBeUndefined();
  });

  it("同一个技能同时装在全局和项目时，不按同名冲突提示，改由 duplicateGlobalNote 给轻提示", () => {
    const same = globalAndProject("codex", 1, "docs", { folder: "/home/.codex/skills/docs", skill_id: 4 }, { folder: "/home/web/.agents/skills/docs", skill_id: 4 });
    const s = snapshot({
      agents: [{ ...agent("codex", ".agents/skills"), name: "Codex", same_name: SameNameRule.SameNameBothShown }],
      projects: [{ id: 1, name: "web-app", path: "/home/web" }] as Snapshot["projects"],
      skillScopes: [
        { skill_id: 4, scope: where("codex"), folder: "/home/.agents/skills/docs" } as SkillScopeInspection,
        { skill_id: 4, scope: where("codex", 1), folder: "/home/web/.agents/skills/docs" } as SkillScopeInspection,
      ],
      sameName: [same],
    } as Partial<Snapshot>);
    expect(skillSameNameNote(s, 4)).toBeUndefined();
    expect(sameNameNote(s, "codex@1", "/home/web/.agents/skills/docs")).toBeUndefined();
    expect(duplicateGlobalNote(s, "codex@1", 4)?.text).toBe("全局也装了同一个技能，Codex 里两份都会出现");
    expect(duplicateGlobalNote(s, "codex@0", 4)).toBeUndefined();
  });

  it("全局侧是与当前版本一致的未纳管副本时，项目里照样给重复安装轻提示;旧版本不误触发", () => {
    const s = snapshot({
      agents: [{ ...agent("codex", ".agents/skills"), name: "Codex", same_name: SameNameRule.SameNameBothShown }],
      skills: [{ id: 4, name: "docs", version_id: 10 }] as Snapshot["skills"],
      unmanaged: [{ ...unmanaged("docs", "codex"), folder: "/home/.agents/skills/docs", skill_id: 4, version_id: 10 }],
    } as Partial<Snapshot>);
    expect(duplicateGlobalNote(s, "codex@1", 4, 10)?.text).toBe("全局也装了同一个技能，Codex 里两份都会出现");
    expect(duplicateGlobalNote(s, "codex@1", 4, 11)).toBeUndefined();
  });

  it("全局文件夹已缺失、或被动共享的 Agent 已被关闭显示时，不误报 duplicateGlobalNote", () => {
    const missing = snapshot({
      agents: [{ ...agent("claude-code", ".claude/skills"), name: "Claude Code", same_name: SameNameRule.SameNameGlobalWins }],
      skillScopes: [
        { skill_id: 4, scope: where("claude-code"), folder: "/home/.claude/skills/docs", status: SkillScopeStatus.SkillScopeMissing } as SkillScopeInspection,
      ],
    } as Partial<Snapshot>);
    expect(duplicateGlobalNote(missing, "claude-code@1", 4)).toBeUndefined();

    const hiddenPassive = snapshot({
      agents: [
        { ...agent("cline", ".agents/skills"), name: "Cline", global_directories: ["/home/.agents/skills"], same_name: SameNameRule.SameNameUnknown },
        { ...agent("codex", ".agents/skills"), name: "Codex", global_directories: ["/home/.agents/skills"], same_name: SameNameRule.SameNameBothShown },
      ],
      agentsShown: { codex: false },
      skillScopes: [
        { skill_id: 4, scope: where("cline"), folder: "/home/.agents/skills/docs", status: SkillScopeStatus.SkillScopeCurrent } as SkillScopeInspection,
        { skill_id: 4, scope: where("codex"), folder: "/home/.agents/skills/docs", status: SkillScopeStatus.SkillScopeCurrent, shared_only: true } as SkillScopeInspection,
      ],
    } as Partial<Snapshot>);
    expect(duplicateGlobalNote(hiddenPassive, "cline@1", 4)?.text).toBe("全局也装了同一个技能");
  });
});

describe("同名不同内容的几份", () => {
  const u = (name: string, agent: string, folder: string, project_id?: number) => ({ name, folder, scope: where(agent, project_id) }) as UnmanagedSkill;
  const here = u("notes", "claude-code", "/home/.claude/skills/notes");
  const there = u("notes", "codex", "/home/.agents/skills/notes");

  it("和同一层的别处比：全局比各 Agent 的全局，项目里的不算", () => {
    const s = snapshot({ unmanaged: [here, there, u("notes", "codex", "/p/.agents/skills/notes", 2), u("other", "codex", "/home/.agents/skills/other")] });
    expect(sameNameScopes(s, "claude-code@0")).toEqual([where("claude-code"), where("codex")]);
  });

  it("别处是同一个文件夹(符号链接指过来的)时不用比", () => {
    const linked = { ...there, link_target: here.folder } as UnmanagedSkill;
    expect(sameNameScopes(snapshot({ unmanaged: [here, linked] }), "claude-code@0")).toEqual([]);
  });

  it("技能库比出内容不同(conflict)时，按这里的文件夹列出别处的那几份;内容一样的合成一条，不算", () => {
    const plan = [
      { name: "notes", conflict: true, folders: [here] },
      { name: "notes", conflict: true, folders: [there] },
      { name: "same", folders: [u("same", "claude-code", "/a"), u("same", "codex", "/b")] },
    ] as PlannedUnmanagedSkill[];
    const copies = sameNameCopies(plan, "claude-code@0");
    expect([...copies.keys()]).toEqual([here.folder]);
    expect(copies.get(here.folder)).toEqual([there]);
  });

  it("同一个作用域里内容一样的另一个文件夹也标 conflict,但不算内容不同", () => {
    // Claude Code 全局有 pdf 和 pdf-copy,Codex 全局有一份 pdf,三份一样：计划拆成两条(一处只能记一个安装)。
    const pdf = u("pdf", "claude-code", "/home/.claude/skills/pdf");
    const copy = u("pdf", "claude-code", "/home/.claude/skills/pdf-copy");
    const codex = u("pdf", "codex", "/home/.agents/skills/pdf");
    const plan = [
      { name: "pdf", conflict: true, folders: [pdf, codex] },
      { name: "pdf", conflict: true, folders: [copy] },
    ] as PlannedUnmanagedSkill[];
    expect(sameNameCopies(plan, "codex@0").size).toBe(0);
  });

  it("文件夹名与 SKILL.md 里的 skill_name 不同时，按 skill_name 判定同一层同名", () => {
    const a = { ...u("notes-local", "claude-code", "/home/.claude/skills/notes-local"), skill_name: "notes" };
    const b = { ...u("notes-codex", "codex", "/home/.agents/skills/notes-codex"), skill_name: "notes" };
    expect(sameNameScopes(snapshot({ unmanaged: [a, b] }), "claude-code@0")).toEqual([where("claude-code"), where("codex")]);
  });
});
