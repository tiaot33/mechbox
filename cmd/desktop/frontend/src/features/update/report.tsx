// 更新完成后的汇报：都换上了用 toast,一次更新时带"回滚";有地方没换上时列出原因，可以单独重试。
import { useEffect, useRef, useState } from "react";
import type { CancellablePromise } from "@wailsio/runtime";
import { LibraryService } from "@bindings/cmd/desktop";
import { ReinstallOutcome, type ReinstallResult, type SourceWriteBackResult } from "@bindings/internal/library";
import { placeKey } from "@/lib/installs";
import { describeError } from "@/lib/errors";
import { messages, useT } from "@/lib/i18n";
import { useSnapshot } from "@/lib/library";
import { shortPath } from "@/lib/paths";
import { eachPlace, placeCount, scopeLabel } from "@/lib/places";
import { skillName } from "@/lib/scope";
import { Modal, ui } from "@/lib/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ListBox, ListRow } from "@/components/ui/list";
import { Notice } from "@/components/ui/notice";
import { confirmLinkedRequests } from "@/components/app/link-notes";
import { placeAgain } from "./run";
import { retryBatches, retryRequests, rollbackOffer, stillFailed, type UpdateOutcome } from "./update-rules";
import { rollbackUpdate } from "./rollback";

function summarize(o: UpdateOutcome): string {
  const t = messages().update;
  const fs = messages().fromScope;
  const base = o.from ? t.summaryFromScope(o.from, o.label, o.placed, o.keptEdited, o.keptMissing) : t.summary(o.local, o.label, o.changed, o.placed, o.keptEdited, o.keptMissing);
  if (!o.sourceWriteBack) return base;
  if (o.sourceWriteBack.outcome === ReinstallOutcome.ReinstallFailed) {
    return `${base} · ${fs.sourceWriteBackFailed(o.sourceWriteBack.error ? describeError(o.sourceWriteBack.error) : "")}`;
  }
  return `${base} · ${fs.sourceWriteBackDone}`;
}

// reportUpdates 汇报一次或几次更新：都换上了用 toast,一次更新时带"回滚";有地方(含本地来源写回)没换上时列出原因，可以单独重试。
export async function reportUpdates(outcomes: UpdateOutcome[]) {
  if (!outcomes.length) return;
  const t = messages().update;
  const hasSourceFail = (o: UpdateOutcome) => o.sourceWriteBack?.outcome === ReinstallOutcome.ReinstallFailed;
  if (outcomes.every((o) => !o.failed.length && !hasSourceFail(o))) {
    if (outcomes.length === 1) {
      const o = rollbackOffer(outcomes);
      ui.toast(summarize(outcomes[0]), "ok", o ? { label: t.rollback, onClick: () => void rollbackUpdate(o.record, o.history) } : undefined);
    } else {
      ui.toast([...outcomes.map(summarize), t.rollbackInHistory].join("\n"));
    }
    return;
  }
  await ui.open((close) => <FailedPlaces outcomes={outcomes} close={() => close()} />);
}

// FailedPlaces 列出没换上的地方和原因;"重试"把它们(含失败的本地来源写回)单独再换一次，结果算进那次更新(回滚时一起装回去)。
// 重试中途关掉弹窗时取消正在换的这一次，后面的集合不再继续。
function FailedPlaces({ outcomes, close }: { outcomes: UpdateOutcome[]; close: () => void }) {
  const s = useSnapshot();
  const tt = useT();
  const t = tt.update;
  const [failed, setFailed] = useState(() => outcomes.map((o) => o.failed));
  const [sourceFailed, setSourceFailed] = useState<(SourceWriteBackResult | undefined)[]>(() =>
    outcomes.map((o) => (o.sourceWriteBack?.outcome === ReinstallOutcome.ReinstallFailed ? o.sourceWriteBack : undefined)),
  );
  const [working, setWorking] = useState(false);
  const alive = useRef(true);
  const call = useRef<CancellablePromise<ReinstallResult[] | null> | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      void call.current?.cancel();
    };
  }, []);
  const sourceFailedCount = sourceFailed.filter(Boolean).length;
  const left = placeCount(s, failed.flat()) + sourceFailedCount;
  const retry = async () => {
    const again = outcomes.flatMap((o, i) => retryRequests(o, failed[i]));
    if (again.length && !(await confirmLinkedRequests(again, t.retryTitle, t.retry))) return;
    if (!alive.current) return;
    setWorking(true);
    const next: ReinstallResult[][] = [];
    const nextSource: (SourceWriteBackResult | undefined)[] = [...sourceFailed];
    for (const [i, o] of outcomes.entries()) {
      const left: ReinstallResult[] = [];
      for (const batch of retryBatches(o, failed[i])) {
        const results = await placeAgain(batch.record, batch.requests, (c) => (call.current = c));
        call.current = null;
        if (!alive.current) return;
        left.push(...stillFailed(failed[i], batch.requests, results));
      }
      next.push(left);
      if (sourceFailed[i] && o.record) {
        const res = await ui.run(() => LibraryService.RetrySourceWriteBack(o.record, true), {
          label: t.retryLabel,
          failed: (r) => r.outcome === ReinstallOutcome.ReinstallFailed,
        });
        if (!alive.current) return;
        nextSource[i] = res && res.outcome === ReinstallOutcome.ReinstallFailed ? res : res ? undefined : sourceFailed[i];
      }
    }
    setWorking(false);
    setFailed(next);
    setSourceFailed(nextSource);
    if (!next.flat().length && !nextSource.some(Boolean)) {
      ui.toast(t.allPlaced);
      close();
    }
  };
  // 只补装、没换版本的(目录没变时的重新读取)不提供回滚：这次没有可退回的改动。
  const single = rollbackOffer(outcomes);
  return (
    <Modal
      title={t.failedTitle}
      onClose={close}
      footer={
        <>
          {single && (
            <Button
              onClick={() => {
                close();
                void rollbackUpdate(single.record, single.history);
              }}
            >
              {t.rollback}
            </Button>
          )}
          <span className="grow" />
          <Button onClick={close}>{t.gotIt}</Button>
          <Button variant="primary" loading={working} disabled={!left} onClick={retry}>
            {t.retryFailed(left)}
          </Button>
        </>
      }
    >
      <Notice className="whitespace-pre-line">
        {outcomes.map(summarize).join("\n")}
        {"\n"}
        {t.failedNotice}
      </Notice>
      <ListBox>
        {sourceFailed.map(
          (wb, i) =>
            wb && (
              <ListRow key={`source-wb-${i}`}>
                <div className="min-w-0 grow">
                  <div>
                    {tt.fromScope.sourceFolderHeading} · <span className="font-mono">{shortPath(s, wb.folder)}</span>
                  </div>
                  {wb.error && <div className="text-body whitespace-pre-line text-muted-foreground">{describeError(wb.error)}</div>}
                </div>
                <Badge tone="critical">{t.notPlaced}</Badge>
              </ListRow>
            ),
        )}
        {eachPlace(s, failed.flat()).map((r) => (
          <ListRow key={placeKey(r)}>
            <div className="min-w-0 grow">
              <div>
                {skillName(s, r.skill_id)} · {scopeLabel(s, r.scope)}
              </div>
              {r.error && <div className="text-body whitespace-pre-line text-muted-foreground">{describeError(r.error)}</div>}
            </div>
            <Badge tone="critical">{t.notPlaced}</Badge>
          </ListRow>
        ))}
      </ListBox>
    </Modal>
  );
}
