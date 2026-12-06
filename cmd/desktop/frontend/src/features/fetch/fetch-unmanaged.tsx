// 逐个入库一个未纳管技能：确认认出的来源(可改链接或清空),入库不动磁盘上的文件夹。
import { useState } from "react";
import { LibraryService } from "@bindings/cmd/desktop";
import type { FetchUnmanagedResult, Skill, SkillID, UnmanagedSkill } from "@bindings/internal/library";
import { unmanagedSourceError } from "@/lib/errors";
import { messages, useT } from "@/lib/i18n";
import { currentSnapshot, useHasWSL, useLoadedSnapshot, type LibraryError } from "@/lib/library";
import { foundSource, isSearchingSource, retryFindSource, useFoundSources, useSearchingSources } from "@/lib/found-sources";
import { handOverNote, outsideLinkNote, unmanagedSkillName } from "@/lib/unmanaged";
import { sameNameFetchNote, sameNameInLibrary, twinNote } from "@/lib/same-name";
import { scopeKey } from "@/lib/scope";
import { placeNames, scopeLabel } from "@/lib/places";
import { sourceLabel, sourceWithRef } from "@/lib/source";
import { resolveFetchInput, shortPath } from "@/lib/paths";
import { Modal, ui, useUI } from "@/lib/ui";
import { flashSkill } from "@/lib/view";
import { chooseAndInstall } from "@/features/install/install-to";
import { Button } from "@/components/ui/button";
import { Field, FieldError, Hint } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Notice } from "@/components/ui/notice";

// fetchUnmanaged 把作用域里一个不是库装的技能(未纳管技能)入库:磁盘上什么都不改，文件夹从此由 app 管。
// 完成后提示它已放进技能库、文件夹原样没动，带"装到别处…";列表里它那一行换成库里技能的一行，滚到看得见的地方闪一下。
// 确认时写清代价：之后还用命令行工具更新它，app 只能报为被手动改过;提交在项目仓库里的，之后在 app 里更新会改动仓库里的文件。
// 来源链接预填 npx skills 来源记录里认出的来源，认不出时预填在 skills.sh 上找到的来源，用户可以改或清空;清空就是没有来源的技能。
// 内容和库里某个技能的某个版本一致时(skill.skill_id),它就是那个技能：不问来源，确认里说清只补记这一处安装、不会多出一个技能。
export async function fetchUnmanaged(skill: UnmanagedSkill) {
  const s = currentSnapshot();
  const t = messages().actions;
  const place = scopeLabel(s, skill.scope);
  const library = s.skills.find((x) => x.id === skill.skill_id);
  const from = library && sourceLabel(s, library.source);
  // 和库里的旧版本一样时说清入库后是旧版本，之后更新、重新安装会换成当前版本。
  const same = library
    ? skill.version_id === library.version_id
      ? t.fetchIdentical(library.name, from!, place)
      : t.fetchIdenticalOld(library.name, from!, place)
    : undefined;
  // 库里已有同名的技能时确认里说出来：可以作为新技能并存，也可以显式归入其中一个已有技能。
  const skillName = unmanagedSkillName(skill);
  const twinSkills = library ? [] : sameNameInLibrary(s, { id: 0, name: skillName });
  const twins = twinSkills.map((x) => ({ skill: x, note: twinNote(s, x) }));
  const outside = skill.link_outside && skill.link_target ? outsideLinkNote(shortPath(s, skill.link_target)) : undefined;
  // 别的作用域里是同一个文件夹(这里链过去，或那里链过来，见 UnmanagedSkill.same_folder)的，库一起记为装在那里：确认时说出来。
  const companions = placeNames(s, skill.same_folder ?? []);
  const outcome = await ui.open<{ result: FetchUnmanagedResult; adopted: boolean }>((close) => (
    <FetchUnmanagedDialog handOver={handOverNote(s, skill, place)} skill={skill} twins={twins} same={same} outside={outside} companions={companions} close={close} />
  ));
  if (!outcome) return;
  const { result: r, adopted } = outcome;
  // 一句话说清它已在技能库里(提示要一眼读完),给下一步"装到别处…";它那一行换成库里技能的一行，闪一下。
  const message = adopted
    ? t.adoptedInto(r.skill.name)
    : r.matched
      ? t.matchedVersion(skill.name, r.skill.name)
      : r.skill.collection_id
        ? t.fetchedTracking(r.skill.name, r.skill.source.label)
        : t.fetched(r.skill.name);
  ui.toast(message, "ok", { label: t.installElsewhere, onClick: () => void chooseAndInstall([r.skill.id]) });
  flashSkill(r.skill.id, scopeKey(skill.scope));
}

// FetchUnmanagedDialog 是入库确认：来源链接可改可清空;读来源失败时留在框里说明原因，用户可以重试、改链接或清空后入库。
function FetchUnmanagedDialog({
  handOver,
  skill,
  twins,
  same,
  outside,
  companions,
  close,
}: {
  handOver: string; // 开头那句：交给 app 管，文件夹原样不动(写出是哪个文件夹)
  skill: UnmanagedSkill;
  twins: { skill: Skill; note: string }[];
  same?: string; // 和库里某个技能一模一样时的说明：不问来源

  outside?: string; // 指向 Agent 目录以外的符号链接时的说明
  companions: string[]; // 别的作用域里是同一个文件夹的那几处，一起记为安装
  close: (value?: { result: FetchUnmanagedResult; adopted: boolean }) => void;
}) {
  const ui = useUI();
  const t = useT();
  const skillName = unmanagedSkillName(skill);
  // 确认框开着时才在 skills.sh 上找到来源的，用户还没动过链接就补上。
  const foundSources = useFoundSources();
  const searchingSources = useSearchingSources();
  const found = foundSource(foundSources, skill);
  const searching = isSearchingSource(skill, searchingSources);
  const [edited, setLink] = useState<string>();
  const [adoptInto, setAdoptInto] = useState<SkillID>(0);
  // 和库里某个技能一样、或显式选择归入已有技能时不问来源，也不带来源：入库只补记安装。
  const link = same || adoptInto ? "" : (edited ?? skill.source_input ?? found ?? "");
  const [error, setError] = useState<LibraryError>();
  const [busy, setBusy] = useState(false);
  const home = useLoadedSnapshot()?.info.home_dir ?? "";
  const wsl = useHasWSL();
  const input = link.trim();
  const resolvedInput = !same && !adoptInto && input ? resolveFetchInput(input, home, wsl) : null;
  // 来源记录里的分支只跟着它认出的那个来源走;用户改了链接就不再带上。
  const ref = input && input === skill.source_input ? skill.source_ref : undefined;
  const submit = async () => {
    if (busy || resolvedInput?.error) return;
    setBusy(true);
    setError(undefined);
    const r = await ui.run(
      () =>
        LibraryService.FetchUnmanaged({
          scope: skill.scope,
          directory: skill.directory,
          name: skill.name,
          source_input: adoptInto ? undefined : resolvedInput?.path,
          source_ref: adoptInto ? undefined : ref,
          adopt_into: adoptInto || undefined,
        }),
      { onError: (err) => (setError(err), true) },
    );
    setBusy(false);
    if (r) close({ result: r, adopted: !same && adoptInto !== 0 });
  };
  return (
    <Modal
      title={t.actions.fetchTitle(skill.name)}
      onClose={() => close()}
      footer={
        <>
          <Button onClick={() => close()}>{t.common.cancel}</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy || !!resolvedInput?.error} autoFocus>
            {t.actions.fetch}
          </Button>
        </>
      }
    >
      <Hint className="unmanaged-hand-over">{handOver}</Hint>
      {same && <Hint className="unmanaged-same-as">{same}</Hint>}
      {companions.length > 0 && <Hint className="unmanaged-same-folder">{t.actions.fetchSameFolder(companions)}</Hint>}
      <Hint>{t.actions.fetchCliCost}</Hint>
      {skill.in_repository && <Notice alert>{t.actions.fetchInRepository}</Notice>}
      {outside && (
        <Notice alert className="unmanaged-link-outside">
          {outside}
        </Notice>
      )}
      {twins.length > 0 && (
        <>
          {!adoptInto && (
            <Notice alert className="unmanaged-same-name">
              {t.actions.sameNameTwins(
                skillName,
                twins.map((x) => x.note),
                sameNameFetchNote(skillName, !!input),
              )}
            </Notice>
          )}
          <Field label={t.actions.adoptIntoLabel}>
            <NativeSelect
              className="unmanaged-adopt-into w-full max-w-none"
              value={adoptInto ? String(adoptInto) : ""}
              onChange={(e) => setAdoptInto(Number(e.target.value) || 0)}
            >
              <option value="">{t.actions.adoptIntoNew(skillName)}</option>
              {twins.map((x) => (
                <option key={x.skill.id} value={x.skill.id}>
                  {t.actions.adoptIntoExisting(x.skill.name, x.note)}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {adoptInto !== 0 && <Hint className="unmanaged-adopt-hint">{t.actions.adoptIntoHint}</Hint>}
        </>
      )}
      {!same && !adoptInto && (
        <>
          <Field label={t.actions.sourceLink}>
            <Input
              className="unmanaged-source font-mono"
              value={link}
              placeholder={t.actions.sourceLinkPlaceholder}
              onChange={(e) => setLink(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void submit()}
            />
            {resolvedInput?.error && <FieldError>{resolvedInput.error}</FieldError>}
          </Field>
          <Hint className="unmanaged-source-note flex items-center gap-2">
            <span>{input ? t.actions.sourceNote(input === found, sourceWithRef(input, ref)) : t.actions.noSourceNote}</span>
            {!input && !skill.source_input && (
              <Button variant="link" size="inline" className="unmanaged-retry-source shrink-0" disabled={searching} onClick={() => void retryFindSource(skill)}>
                {t.drawer.findSourceRetry}
              </Button>
            )}
          </Hint>
        </>
      )}
      {error && (
        <Notice alert className="unmanaged-error whitespace-pre-line">
          {unmanagedSourceError(error, skillName)}
        </Notice>
      )}
    </Modal>
  );
}
