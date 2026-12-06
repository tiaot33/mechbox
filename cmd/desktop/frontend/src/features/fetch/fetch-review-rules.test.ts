// 入库预览：分组标题上的勾选，勾上的候选提到的没勾的候选。
import { describe, expect, it } from "vitest";
import type { Candidate, Skill } from "@bindings/internal/library";
import type { Snapshot } from "@/lib/library";
import { messages } from "@/lib/i18n";
import { fetchResultSummary, libraryTwins, toggleCandidates, unpickedMentions } from "./fetch-review-rules";

const candidate = (name: string, extra: Partial<Candidate> = {}) => ({ name, path: name, ...extra }) as Candidate;

describe("分组标题上的勾选", () => {
  const members = [candidate("a"), candidate("b"), candidate("old", { fetched: 3 })];

  it("组里没入库的都勾上时取消全组，否则全组勾上;已入库的不动", () => {
    expect([...toggleCandidates(new Set(["a"]), members)].sort()).toEqual(["a", "b"]);
    expect([...toggleCandidates(new Set(["a", "b", "x"]), members)]).toEqual(["x"]);
  });
});

describe("勾上的候选提到的没勾的候选", () => {
  const candidates = [
    candidate("a", { mentions: ["b", "c", "d", "lib", "nope"] }),
    candidate("b"),
    candidate("c"),
    candidate("d", { fetched: 3 }),
    candidate("lib"),
  ];
  const s = { skills: [{ id: 9, name: "lib" } as Skill] } as unknown as Snapshot;

  it("只说同一份预览里没勾、还没入库、库里也没有同名的", () => {
    expect(unpickedMentions(s, candidates, new Set(["a", "c"]), candidates[0])).toEqual(["b"]);
  });

  it("库里的同名技能：还没入库的候选才算，库还没读到时没有", () => {
    expect(libraryTwins(s, candidates[4]).map((x) => x.id)).toEqual([9]);
    expect(libraryTwins(s, candidate("lib", { fetched: 9 }))).toEqual([]);
    expect(libraryTwins(undefined, candidates[4])).toEqual([]);
  });

  it("没勾上的候选不说;库里的技能还没读到时不认同名", () => {
    expect(unpickedMentions(s, candidates, new Set(), candidates[0])).toEqual([]);
    expect(unpickedMentions(undefined, candidates, new Set(["a"]), candidates[0])).toEqual(["b", "c", "lib"]);
  });
});

describe("入库完成提示摘要", () => {
  const s = {
    skills: [
      { id: 10, name: "installed-old" } as Skill,
      { id: 11, name: "unused-old" } as Skill,
    ],
    skillScopes: [{ skill_id: 10 }],
  } as unknown as Snapshot;

  it("区分全新入库、接上已有且已安装技能、接上已有未安装技能以及混合入库", () => {
    const candidates = [
      candidate("fresh"),
      candidate("installed-old", { matches_skill_id: 10 }),
      candidate("unused-old", { matches_skill_id: 11 }),
    ];
    const t = messages().review;

    const allNew = fetchResultSummary(s, candidates, [{ id: 20 }, { id: 21 }]);
    expect(allNew).toEqual({ linked: 0, uninstalled: 2 });
    expect(t.fetched(["a", "b"], true, allNew.linked, allNew.uninstalled)).toBe("已入库 2 个技能：a、b；还没装到任何 Agent");

    const linkedInstalled = fetchResultSummary(s, candidates, [{ id: 10 }]);
    expect(linkedInstalled).toEqual({ linked: 1, uninstalled: 0 });
    expect(t.fetched(["installed-old"], false, linkedInstalled.linked, linkedInstalled.uninstalled)).toBe(
      "已为 1 个已有技能接上来源：installed-old，在「技能库」里",
    );
    expect(t.fetched(["installed-old"], true, linkedInstalled.linked, linkedInstalled.uninstalled)).toBe(
      "已为 1 个已有技能接上来源：installed-old",
    );

    const linkedUnused = fetchResultSummary(s, candidates, [{ id: 11 }]);
    expect(linkedUnused).toEqual({ linked: 1, uninstalled: 1 });
    expect(t.fetched(["unused-old"], true, linkedUnused.linked, linkedUnused.uninstalled)).toBe(
      "已为 1 个已有技能接上来源：unused-old；还没装到任何 Agent",
    );

    const mixed = fetchResultSummary(s, candidates, [{ id: 20 }, { id: 10 }]);
    expect(mixed).toEqual({ linked: 1, uninstalled: 1 });
    expect(t.fetched(["fresh", "installed-old"], true, mixed.linked, mixed.uninstalled)).toBe(
      "已入库 2 个技能：fresh、installed-old（其中 1 个接上了已有技能）；其中 1 个还没装到任何 Agent",
    );
  });

  it("同名候选排除会直接接上来源的已有无来源技能", () => {
    expect(libraryTwins(s, candidate("installed-old", { matches_skill_id: 10 }))).toEqual([]);
  });
});
