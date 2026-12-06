// 在 skills.sh 上给未纳管技能找到的来源：来源记录认不出来源的未纳管技能，列出之后在后台去 skills.sh 找来源，找到的陆续补到界面上。
// 认出是库里哪个技能的(和它一样，或是它在来源里的新版)跟着那个技能的来源，不找。
// 主界面的快照每读到一次(读快照本身只读数据),就给其中还没找过的发起一轮;快照没变时也照样看一遍，上次出错没找成的这时再找。
import { useSyncExternalStore } from "react";
import { hashKey } from "@tanstack/react-query";
import { LibraryService } from "@bindings/cmd/desktop";
import type { PlannedUnmanagedSkill, Scope, UnmanagedSkill } from "@bindings/internal/library";
import { queryClient, snapshotQuery } from "./library";
import { scopeKey } from "./scope";

// found 按作用域、技能目录与文件夹名记下这次打开 app 以来找过的：值是找到的来源，找过没找到的为 ""，不再重复找;
// 找的过程中出错(取消、技能库报错)的不记，下次读到快照时再找。
let found: ReadonlyMap<string, string> = new Map();
let searching: ReadonlySet<string> = new Set();
// round 在拉回整库时加一：之前发出、晚返回的那一轮按旧库的作用域找的，结果不再记下。
let round = 0;
const listeners = new Set<() => void>();

// 同一个作用域的几个技能目录里可以有同名的文件夹，按目录分开记。
function folderKey(scope: Scope, directory: string | undefined, name: string): string {
  return `${scopeKey(scope)}/${directory ?? ""}/${name}`;
}

function notify() {
  for (const listener of listeners) listener();
}

export interface SearchSourcesResult {
  found: number;
  failed: boolean;
}

function findSources(unmanaged: UnmanagedSkill[]): Promise<SearchSourcesResult> {
  const pending = unmanaged.filter((u) => {
    const key = folderKey(u.scope, u.directory, u.name);
    return !u.source_input && !u.skill_id && !u.source_latest_of && !found.has(key) && !searching.has(key);
  });
  if (pending.length === 0) return Promise.resolve({ found: 0, failed: false });
  const keys = pending.map((u) => folderKey(u.scope, u.directory, u.name));
  const startedSearching = new Set(searching);
  for (const key of keys) startedSearching.add(key);
  searching = startedSearching;
  notify();
  const started = round;
  return LibraryService.FindUnmanagedSources({ folders: pending.map((u) => ({ scope: u.scope, directory: u.directory, name: u.name })) }).then(
    (results) => {
      if (started !== round) return { found: 0, failed: false };
      const next = new Map(found);
      for (const key of keys) next.set(key, "");
      let matched = 0;
      for (const r of results ?? []) {
        next.set(folderKey(r.scope, r.directory, r.name), r.source_input);
        if (r.source_input) matched++;
      }
      const nextSearching = new Set(searching);
      for (const key of keys) nextSearching.delete(key);
      searching = nextSearching;
      found = next;
      notify();
      return { found: matched, failed: false };
    },
    () => {
      if (started === round) {
        const nextSearching = new Set(searching);
        for (const key of keys) nextSearching.delete(key);
        searching = nextSearching;
        notify();
      }
      return { found: 0, failed: true };
    },
  );
}

// 快照每读到一次就看一遍;写操作流程用 setQueryData 改快照里的设置(manual)不算读到。
const snapshotHash = hashKey(snapshotQuery.queryKey);
queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
  if (event.query.queryHash !== snapshotHash) return;
  const s = queryClient.getQueryData(snapshotQuery.queryKey);
  if (s) findSources(s.unmanaged);
});

// forgetFoundSources 在拉回整库之后清掉找到的来源(按作用域记着，作用域里带项目 ID),还没返回的那一轮作废。
// 由 view.ts 的 forgetLibrary 调用。
export function forgetFoundSources() {
  round++;
  found = new Map();
  searching = new Set();
  notify();
}

// retryFindSource 清掉一个未纳管技能之前记下的空结果并立刻重新去 skills.sh 搜索来源。
export function retryFindSource(skill: UnmanagedSkill): Promise<SearchSourcesResult> {
  const key = folderKey(skill.scope, skill.directory, skill.name);
  if (searching.has(key)) return Promise.resolve({ found: 0, failed: false });
  if (found.get(key) === "") {
    const next = new Map(found);
    next.delete(key);
    found = next;
    notify();
  }
  return findSources([skill]);
}

// retryAllFoundSources 清掉这批未纳管技能里之前记下的空结果并重新向 skills.sh 搜索来源。
export function retryAllFoundSources(unmanaged: UnmanagedSkill[]): Promise<SearchSourcesResult> {
  const candidates = unmanaged.filter((u) => !u.source_input && !u.skill_id && !u.source_latest_of);
  if (candidates.length === 0) return Promise.resolve({ found: 0, failed: false });
  const next = new Map(found);
  let changed = false;
  for (const u of candidates) {
    const key = folderKey(u.scope, u.directory, u.name);
    if (!searching.has(key) && next.get(key) === "") {
      next.delete(key);
      changed = true;
    }
  }
  if (changed) {
    found = next;
    notify();
  }
  return findSources(candidates);
}

// useSearchingSources 订阅当前正在向 skills.sh 查找来源的未纳管技能集合。
export function useSearchingSources(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => searching);
}

// isSearchingSource 说明这个未纳管技能眼下是不是正在向 skills.sh 查找来源。
export function isSearchingSource(skill: UnmanagedSkill, active: ReadonlySet<string> = searching): boolean {
  return active.has(folderKey(skill.scope, skill.directory, skill.name));
}

// isSearchingAny 说明这批未纳管技能里是不是至少有一个正在向 skills.sh 查找来源。
export function isSearchingAny(unmanaged: UnmanagedSkill[], active: ReadonlySet<string> = searching): boolean {
  return unmanaged.some((u) => isSearchingSource(u, active));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// FoundSources 是在 skills.sh 上找到的来源，用 foundSource 取一个未纳管技能的。
export type FoundSources = ReadonlyMap<string, string>;

// useFoundSources 订阅在 skills.sh 上找到的来源：找到新的时重新渲染。
export function useFoundSources(): FoundSources {
  return useSyncExternalStore(subscribe, () => found);
}

// foundSource 是在 skills.sh 上给这个未纳管技能找到的来源;来源记录认得出、还没找完或没找到时为 undefined。
// 认出是库里哪个技能的(和它一样，或是它在来源里的新版)跟着那个技能的来源，之前找到的来源不再用。
export function foundSource(sources: FoundSources, skill: UnmanagedSkill): string | undefined {
  if (skill.source_input || skill.skill_id || skill.source_latest_of) return undefined;
  return sources.get(folderKey(skill.scope, skill.directory, skill.name)) || undefined;
}

// withFoundSource 给来源记录认不出来源的那一条补上在 skills.sh 上找到的来源(取第一处找到的),
// 和来源记录认出的一样预填、分组。
export function withFoundSource(sources: FoundSources, planned: PlannedUnmanagedSkill): PlannedUnmanagedSkill {
  if (planned.source_input || planned.error || planned.skill_id || planned.source_latest_of) return planned;
  for (const folder of planned.folders ?? []) {
    const input = foundSource(sources, folder);
    if (input) return { ...planned, source_input: input, source_ref: undefined };
  }
  return planned;
}
