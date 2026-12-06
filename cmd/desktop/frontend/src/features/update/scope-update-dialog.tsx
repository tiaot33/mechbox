// 用目录里的修改更新(issue #185):对巡检为被手动改过的那一处，把那里的内容作为技能在库里的新版本，并换到勾选的其他地方。
// 和从来源更新是同一种更新(执行见 run.ts):一次确认先换库、再逐处重新安装，留下记录、能回滚。
// 其他地方默认全勾，用户改过的地方默认不勾，项目不在这台机器上的不能勾。
import { useEffect, useState } from "react";
import { LibraryService } from "@bindings/cmd/desktop";
import { LocalSourceStatus, type Scope, type Skill, type UpdatePlan } from "@bindings/internal/library";
import { chosenInstallOn, defaultWriteBackSource, noInstallChoices, toggleInstallOn, type InstallChoices } from "@/lib/consent";
import { describeError } from "@/lib/errors";
import { changedFiles } from "@/lib/diff";
import { useT } from "@/lib/i18n";
import { useSnapshot, type LibraryError } from "@/lib/library";
import { shortPath } from "@/lib/paths";
import { placeNames, scopeLabel } from "@/lib/places";
import { cn } from "@/lib/utils";
import { Modal, ui, useBusy, useUI } from "@/lib/ui";
import { reportUpdates } from "./report";
import { RiskList } from "./plan-sections";
import { runUpdate } from "./run";
import { sameFolderAsSource, stalePlan } from "./update-rules";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/field";
import { ListBox, ListRow } from "@/components/ui/list";
import { Notice } from "@/components/ui/notice";
import { Spinner } from "@/components/ui/spinner";
import { Places } from "./places";
import { SkillDiff } from "./skill-diff";

const sectionClass = "mt-1 text-body font-semibold";

// updateFromScope 打开"用这里的修改更新":把巡检为被手动改过的那一处的内容作为技能的新版本，并换到勾选的其他地方。
export function updateFromScope(skill: Skill, scope: Scope) {
  return ui.open((close) => <ScopeUpdateDialog skill={skill} scope={scope} onClose={() => close()} />);
}

function ScopeUpdateDialog({ skill, scope, onClose }: { skill: Skill; scope: Scope; onClose: () => void }) {
  const s = useSnapshot();
  const ui = useUI();
  const busy = useBusy();
  const t = useT().fromScope;
  const place = scopeLabel(s, scope);
  const title = t.title(place, skill.name);
  const [generation, setGeneration] = useState(0);
  const [plan, setPlan] = useState<UpdatePlan | null>(null);
  const [failed, setFailed] = useState<LibraryError | null>(null);
  const [installChoices, setInstallChoices] = useState<InstallChoices>(noInstallChoices);
  const [writeBack, setWriteBack] = useState(false);
  const [path, setPath] = useState("");
  const [conflict, setConflict] = useState(false);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setFailed(null);
    const call = LibraryService.PlanUpdateFromScope(skill.id, scope);
    void ui.read(() => call, {
      onError: (err) => {
        if (!cancelled) setFailed(err);
        return true;
      },
    }).then((p) => {
      if (cancelled || !p) return;
      const item = p.skills?.[0];
      setPlan(p);
      setInstallChoices(noInstallChoices);
      setWriteBack(defaultWriteBackSource(p.source_folder));
      setConflict(false);
      setPath(item?.risks?.[0]?.path ?? changedFiles(item?.diff)[0]?.path ?? "");
    });
    return () => {
      cancelled = true;
      void call.cancel();
    };
    // ui 随忙碌状态变，不放进依赖，否则生成计划本身就会触发重新生成。
  }, [skill.id, scope.agent, scope.project_id, generation]);

  const replan = () => setGeneration((n) => n + 1);

  if (!plan) {
    return (
      <Modal title={title} wide onClose={onClose}>
        {failed ? (
          <>
            <Notice alert className="whitespace-pre-line">
              {t.readFailed}
              {"\n"}
              {describeError(failed)}
            </Notice>
            <div>
              <Button onClick={replan}>{t.retry}</Button>
            </div>
          </>
        ) : (
          <Hint className="flex items-center gap-1.5">
            <Spinner /> {t.reading(place)}
          </Hint>
        )}
      </Modal>
    );
  }

  const item = plan.skills![0];
  const places = plan.installs ?? [];
  // 计划里不列的其他地方和取内容的这一处是同一个文件夹(共用目录，或符号链接指向同一个文件夹):内容已经是这份修改。
  const same = sameFolderAsSource(s, skill.id, scope, places);
  const risks = item.risks ?? [];
  const installOn = chosenInstallOn(installChoices);
  const locked = working || busy;

  const onStale = (err: LibraryError) => {
    if (!stalePlan(err)) return false;
    setConflict(true);
    return true;
  };

  const run = async () => {
    setWorking(true);
    const o = await runUpdate(plan, skill.name, new Set([skill.id]), installOn, place, false, writeBack);
    setWorking(false);
    if (o === "conflict") return setConflict(true);
    if (!o) return;
    onClose();
    await reportUpdates([o]);
  };

  return (
    <Modal
      title={title}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="grow" />
          <Button onClick={onClose}>{t.cancel}</Button>
          <Button variant="primary" disabled={conflict || (locked && !working)} loading={working} onClick={run}>
            {t.update}
          </Button>
        </>
      }
    >
      {conflict && (
        <Notice alert action={<Button onClick={replan}>{t.reread}</Button>}>
          {t.conflict}
        </Notice>
      )}
      <Hint>{t.becomes(place, skill.name)}</Hint>
      <RiskList risks={risks} onView={setPath} />
      <SkillDiff plan={plan} item={item} path={path} onPath={setPath} onError={onStale} />

      {plan.source_folder && (
        <>
          <div className={sectionClass}>{t.sourceFolderHeading}</div>
          <ListBox>
            <ListRow className="scope-update-source-folder flex-col items-stretch gap-0.5">
              <label className={cn("flex flex-wrap items-center gap-x-1.5 gap-y-0.5", !plan.source_folder.root_missing && "cursor-pointer")}>
                <input
                  type="checkbox"
                  className="scope-update-write-back shrink-0 accent-primary"
                  checked={writeBack}
                  disabled={plan.source_folder.root_missing}
                  onChange={(e) => setWriteBack(e.target.checked)}
                />
                <span>{t.sourceFolderWriteBack}</span>
                {plan.source_folder.root_missing && <Badge>{t.sourceFolderRootMissing}</Badge>}
                {!plan.source_folder.root_missing && plan.source_folder.status === LocalSourceStatus.LocalSourceModified && (
                  <Badge tone="warn">{t.sourceFolderModified}</Badge>
                )}
                {!plan.source_folder.root_missing && plan.source_folder.status === LocalSourceStatus.LocalSourceMissing && (
                  <Badge tone="critical">{t.sourceFolderMissing}</Badge>
                )}
              </label>
              <span className="font-mono text-caption text-muted-foreground break-all">{shortPath(s, plan.source_folder.folder)}</span>
              {plan.source_folder.status === LocalSourceStatus.LocalSourceModified && plan.source_folder.diff && (
                <div className="scope-update-source-diff mt-1 flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
                  <span>{t.sourceFolderDiffLabel}</span>
                  {changedFiles(plan.source_folder.diff).map((f) => (
                    <span key={f.path} className="rounded bg-muted px-1.5 py-0.5 font-mono">
                      {f.kind === "added" ? "+" : f.kind === "deleted" ? "-" : "~"} {f.path}
                    </span>
                  ))}
                </div>
              )}
            </ListRow>
          </ListBox>
        </>
      )}

      {same.length > 0 && (
        <Hint className="scope-update-same">
          {t.same(placeNames(s, same))}
        </Hint>
      )}
      {places.length > 0 ? (
        <>
          <div className={sectionClass}>{t.places}</div>
          <Places
            places={places}
            name={() => skill.name}
            on={installOn}
            onToggle={(p) => setInstallChoices((c) => toggleInstallOn(c, p))}
            modified={t.modifiedHere}
          />
          <Hint>{t.uncheckedNote}</Hint>
        </>
      ) : (
        same.length === 0 && <Hint>{t.nowhereElse(skill.name)}</Hint>
      )}
    </Modal>
  );
}
