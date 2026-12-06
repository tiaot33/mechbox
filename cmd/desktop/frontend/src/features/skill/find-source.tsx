// 给没有来源的技能兜底查找并接上来源：自动去 skills.sh 搜索同名候选(按已在跟与内容相似度排序),也支持随时重搜或手动填地址。
import { useCallback, useEffect, useState } from "react";
import { Browser } from "@wailsio/runtime";
import { LibraryService } from "@bindings/cmd/desktop";
import { ErrorCode, type Skill, type SkillSourceCandidate } from "@bindings/internal/library";
import { attachSourceError, describeError } from "@/lib/errors";
import { useT } from "@/lib/i18n";
import { toLibraryError, useHasWSL, useLoadedSnapshot, type LibraryError } from "@/lib/library";
import { resolveFetchInput } from "@/lib/paths";
import { Modal, ui, useUI } from "@/lib/ui";
import { openDrawer } from "@/lib/view";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldError, Hint } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";

export function openFindSource(skill: Skill, replace = false): void {
  void ui.open<void>((close) => <FindSourceDialog skill={skill} replace={replace} close={() => close()} />);
}

function FindSourceDialog({ skill, replace, close }: { skill: Skill; replace: boolean; close: () => void }) {
  const ui = useUI();
  const t = useT();
  const d = t.drawer;
  const [loading, setLoading] = useState(true);
  const [candidates, setCandidates] = useState<SkillSourceCandidate[]>([]);
  const [searchError, setSearchError] = useState<LibraryError>();
  const [manualInput, setManualInput] = useState("");
  const [attachError, setAttachError] = useState<LibraryError>();
  const [attaching, setAttaching] = useState<string>();
  const home = useLoadedSnapshot()?.info.home_dir ?? "";
  const wsl = useHasWSL();
  const manual = resolveFetchInput(manualInput, home, wsl);

  const search = useCallback(async () => {
    setLoading(true);
    setSearchError(undefined);
    try {
      const found = await LibraryService.FindSkillSources(skill.id);
      setCandidates(found ?? []);
    } catch (err) {
      setSearchError(toLibraryError(err));
      setCandidates([]);
    } finally {
      setLoading(false);
    }
  }, [skill.id]);

  useEffect(() => {
    void search();
  }, [search]);

  const bind = async (input: string, display = input) => {
    const trimmed = input.trim();
    if (!trimmed || attaching) return;
    setAttaching(trimmed);
    setAttachError(undefined);
    const saved = await ui.run(() => LibraryService.AttachSource({ skill_id: skill.id, source_input: trimmed, replace: replace || undefined }), {
      label: d.attachingSource(skill.name),
      success: d.attachedSource(skill.name, display.trim() || trimmed),
      onError: (err) => {
        setAttachError(err);
        const other = err.code === ErrorCode.AlreadyExists ? err.details?.skill_id : undefined;
        if (other) {
          ui.toast(attachSourceError(err, skill.name), "error", { label: d.openTwin(skill.name), onClick: () => openDrawer(other) });
        }
        return true;
      },
    });
    setAttaching(undefined);
    if (saved) close();
  };

  const bindManual = () => {
    if (manual?.path) void bind(manual.path, manualInput.trim());
  };

  return (
    <Modal
      title={replace ? d.replaceSourceTitle(skill.name) : d.findSourceTitle(skill.name)}
      onClose={close}
      footer={
        <>
          <Button onClick={() => void search()} disabled={loading || !!attaching}>
            {d.findSourceRetry}
          </Button>
          <Button onClick={close}>{t.common.close}</Button>
        </>
      }
    >
      <Hint>{d.attachSourceBody}</Hint>
      {loading && <Hint className="find-source-loading">{d.findSourceSearching}</Hint>}
      {!loading && searchError && (
        <Notice alert className="find-source-error">
          {describeError(searchError)}
        </Notice>
      )}
      {!loading && !searchError && candidates.length === 0 && <Hint className="find-source-empty">{d.findSourceEmpty}</Hint>}
      {!loading && candidates.length > 0 && (
        <ul className="find-source-list flex flex-col gap-2">
          {candidates.map((c) => {
            const percent = Math.round((c.similarity ?? 0) * 100);
            return (
              <li key={c.source_input} className="find-source-candidate flex items-center justify-between gap-2 rounded-control border border-border px-2.5 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-mono text-body">{c.source_input}</span>
                    {c.followed && <Badge tone="info">{d.findSourceFollowed}</Badge>}
                    {c.matched && <Badge tone="update">{d.findSourceMatched}</Badge>}
                    {!c.matched && percent > 0 && <Badge tone="plain">{d.findSourceSimilarity(percent)}</Badge>}
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-caption text-muted-foreground">
                    {c.installs != null && <span>{c.installs.toLocaleString()}</span>}
                    {c.detail_url && (
                      <Button variant="link" size="inline" onClick={() => void Browser.OpenURL(c.detail_url!)}>
                        skills.sh
                      </Button>
                    )}
                  </div>
                </div>
                <Button size="sm" variant={c.matched ? "primary" : "default"} disabled={!!attaching} onClick={() => void bind(c.source_input)}>
                  {d.attachSource}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <Field label={d.findSourceManualLabel}>
        <div className="flex items-center gap-2">
          <Input
            className="find-source-manual flex-1 font-mono"
            value={manualInput}
            placeholder={d.findSourceManualPlaceholder}
            onChange={(e) => {
              setManualInput(e.target.value);
              setAttachError(undefined);
            }}
            onKeyDown={(e) => e.key === "Enter" && bindManual()}
          />
          <Button variant="primary" className="shrink-0" disabled={!manual?.path || !!attaching} onClick={bindManual}>
            {d.attachSource}
          </Button>
        </div>
        {manual?.error && <FieldError>{manual.error}</FieldError>}
      </Field>
      {attachError && (
        <Notice alert className="find-source-attach-error whitespace-pre-line">
          {attachSourceError(attachError, skill.name)}
        </Notice>
      )}
    </Modal>
  );
}
