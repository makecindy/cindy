import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, ChevronRight } from 'lucide-react';
import { useProviders } from '@/hooks/useProviders';
import { Button } from '@/components/ui/button';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ModelGroupAlignmentPlanView, ModelGroupAlignmentTaskView, ModelGroupStrategy } from '../../../shared/modelGroups';
import { describeProviderTaskTarget, localProviderTaskIndex, type ProviderTaskRouteIndex } from './providerTaskRows';
import { ProviderTaskListPanel, ProviderTaskListRow } from './ProviderTasksInUse';

const key = 'modelGroups.alignment';
const ratio = (values: readonly number[]) => values.join(' : ');

export function ModelGroupAlignment({ routeId, strategy, revision, sourceLabels, taskRouteIndex }: {
  routeId: string; strategy: ModelGroupStrategy; revision: object; sourceLabels: ReadonlyMap<string, string>; taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  if (strategy !== 'weighted' && strategy !== 'rotate') return null;
  return <AlignmentEntry key={routeId} routeId={routeId} revision={revision} sourceLabels={sourceLabels} taskRouteIndex={taskRouteIndex} />;
}

function AlignmentEntry({ routeId, revision, sourceLabels, taskRouteIndex }: {
  routeId: string; revision: object; sourceLabels: ReadonlyMap<string, string>; taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  const { t } = useTranslation();
  const shown = useWindowShown();
  const { providers } = useProviders();
  const index = taskRouteIndex ?? localProviderTaskIndex(providers, '', null);
  const [plan, setPlan] = useState<ModelGroupAlignmentPlanView | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const epoch = useRef(0);
  const inMutation = useRef(false);
  const api = window.electronAPI?.modelGroups;
  const refresh = useCallback(async () => {
    if (!api?.alignmentPlan) return;
    const request = ++epoch.current;
    const owner = getDataOwnerGeneration();
    const current = () => epoch.current === request && isDataOwnerGenerationCurrent(owner);
    setLoading(true);
    try {
      const next = await api.alignmentPlan({ routeId });
      if (current()) setPlan(next);
    } catch {
      if (current()) setError(true);
    } finally {
      if (current()) setLoading(false);
    }
  }, [api, routeId]);

  useEffect(() => {
    if (!shown || !api?.alignmentPlan) return;
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offOwner = subscribeDataOwnerGeneration(() => {
      epoch.current++;
      setPlan(null);
      setOpen(false);
      void refresh();
    });
    const offPatch = window.electronAPI?.localDb?.sessionsPush?.onPatched(({ patch }, owner) => {
      if (!isDataOwnerPushCurrent(owner) || !('modelGroupBinding' in patch || 'lastActivityAt' in patch
        || 'lastTurnEndedAt' in patch || 'activeTurnStartedAt' in patch || 'archivedAt' in patch)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 250);
    });
    return () => { epoch.current++; clearTimeout(timer); offPatch?.(); offOwner(); };
  }, [api, refresh, revision, shown]);

  const details = plan?.details;
  const pending = details?.pending ?? [];
  const isPending = pending.length > 0;
  const close = () => {
    if (inMutation.current) return;
    setOpen(false);
    setExpanded(false);
    setError(false);
  };
  const mutate = async () => {
    if (!plan || !details || !api || inMutation.current || loading) return;
    const owner = getDataOwnerGeneration();
    inMutation.current = true;
    setBusy(true);
    setError(false);
    try {
      if (isPending) {
        for (const planId of new Set(pending.map(task => task.planId))) {
          if (!isDataOwnerGenerationCurrent(owner)) return;
          await api.alignmentUndo({ routeId, planId });
        }
      } else await api.alignmentApply({ routeId, planId: plan.planId });
      if (isDataOwnerGenerationCurrent(owner)) { setOpen(false); setExpanded(false); }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) setError(true);
    } finally {
      inMutation.current = false;
      setBusy(false);
      if (isDataOwnerGenerationCurrent(owner)) void refresh();
    }
  };
  const retiring = details?.retiringSources ?? [];
  const retiredTaskCount = retiring.reduce((count, source) => count + source.count, 0);
  const hasDeviation = plan?.aligned === false || retiredTaskCount > 0;
  if (!plan || !details || (!open && !isPending && !hasDeviation)) return null;
  const items = isPending ? pending : details.proposed;
  const retiredSource = retiring.map(source => sourceLabels.get(source.key) ?? t(`${key}.sourceUnknown`))
    .join(t('commonUi.listSeparator'));
  const current = retiredTaskCount ? t(`${key}.retiring`, { source: retiredSource, count: retiredTaskCount })
    : t(`${key}.actual`, { ratio: ratio(details.actualRatio) });
  const target = t(`${key}.target`, { ratio: ratio(details.targetRatio) });
  const action = retiredTaskCount ? t(`${key}.retireAction`) : target;
  const title = retiredTaskCount ? t(`${key}.retireTitle`, { source: retiredSource }) : target;
  const description = t(`${key}.description`, { count: plan.total, moves: plan.moves.length });
  const otherComputers = details.otherComputers
    ? t(`${key}.otherComputers`, { count: details.otherComputers }) : null;
  const renderTask = (task: ModelGroupAlignmentTaskView) => {
    const destination = task.destination;
    const { modelName, engine } = describeProviderTaskTarget(index, index.local, null, { ...task, providerId: task.providerId ?? null });
    const statusText = task.stayReason ? t(`${key}.stay.${task.stayReason}`)
      : isPending ? t(`${key}.waiting`)
        : task.reasons?.length ? task.reasons.map(reason => t(`${key}.reason.${reason}`)).join(' · ') : t(`${key}.reason.balance`);
    return <ProviderTaskListRow key={task.sessionId} fallback={task} statusText={statusText} onClose={close}
      row={{ status: task.running ? 'running' : 'idle', activityAt: new Date(task.activeAt).toISOString(), agentKind: task.agentKind, modelName, pluginEngine: engine,
        ...(destination ? { nextTurn: { kind: 'pendingSwitch', modelName: describeProviderTaskTarget(index, index.local, null, { ...destination, agentKind: task.agentKind, providerId: destination.providerId ?? null }).modelName,
          source: sourceLabels.get(destination.source) ?? destination.providerId ?? t(`${key}.sourceUnknown`) } } : {}) }} />;
  };

  return <>
    {(isPending || hasDeviation) && <Button ref={returnFocus} type="button" variant="secondary" size="sm"
      title={isPending ? undefined : `${current} · ${action}`}
      aria-haspopup="dialog" data-model-group-alignment-entry={isPending ? 'pending' : retiredTaskCount ? 'retiring' : 'deviation'}
      data-settings-search-action="Opens a preview of task distribution; changes no setting"
      className="min-w-0 max-w-[70%] shrink-0 px-3 text-12 tabular-nums"
      onClick={() => { setError(false); setOpen(true); void refresh(); }}>
      {isPending ? <span className="truncate">{t(`${key}.pendingEntry`, { count: pending.length })}</span> : <>
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--warning-accent)]">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
          <span className="truncate">{current}</span>
        </span>
        <span aria-hidden>·</span><span className="shrink-0">{action}</span>
      </>}
    </Button>}
    {open && <ProviderTaskListPanel returnFocus={returnFocus} onClose={close}
      title={isPending ? t(`${key}.pendingTitle`) : title}
      description={isPending ? t(`${key}.pendingDescription`, { count: pending.length })
        : [description, otherComputers].filter(Boolean).join(' · ')}
      footer={<div className="flex flex-wrap justify-end gap-2 px-5 py-3">
        {error && <p role="alert" className="basis-full text-12 text-[var(--text-danger)]">{t(`${key}.error`)}</p>}
        {isPending && <Button data-settings-search-action="Cancels this route's pending task moves without changing route settings" size="sm" variant="secondary" disabled={busy || loading} onClick={() => void mutate()}>{t(`${key}.undo`)}</Button>}
        <Button data-settings-search-action="Closes the alignment dialog without applying or undoing moves; changes no settings" size="sm" variant={isPending ? 'cta' : 'secondary'} disabled={busy} onClick={close}>{t(`${key}.${isPending ? 'close' : 'cancel'}`)}</Button>
        {!isPending && <Button data-settings-search-action="Schedules the proposed task moves for their next messages without changing route settings" size="sm" variant="cta" disabled={busy || loading || !items.length} onClick={() => void mutate()}>{t(`${key}.apply`)}</Button>}
      </div>}>
      <div className="flex flex-col gap-4 py-4 pl-3 pr-4">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,136px),1fr))] gap-2">
          {details.sources.map(source => <div key={source.key} className="min-w-0 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5">
            <div className="truncate text-12 text-[var(--text-secondary)]" title={sourceLabels.get(source.key)}>{sourceLabels.get(source.key) ?? t(`${key}.sourceUnknown`)}</div>
            <div className="mt-1 flex items-center gap-2 text-15 font-medium tabular-nums text-[var(--text-primary)]">
              <span>{t(`${key}.taskCount`, { count: source.actual })}</span><ArrowRight aria-hidden size={13} className="shrink-0 text-[var(--text-tertiary)]" /><span>{t(`${key}.taskCount`, { count: source.projected })}</span>
              {source.target !== null && <span className="text-12 font-normal text-[var(--text-secondary)]">{t(`${key}.sourceTarget`, { count: source.target })}</span>}
            </div>
          </div>)}
        </div>
        {plan.blocked.length > 0 && <div role="status" data-alignment-blocked className="rounded-lg border border-[var(--border-default)] px-3 py-2.5 text-12 text-[var(--text-secondary)]">
          <p className="font-medium text-[var(--warning-accent)]">{t(`${key}.blockedTitle`)}</p>
          <ul className="mt-1 list-disc pl-4">{plan.blocked.map(reason => <li key={reason}>{t(`${key}.blocked.${reason}`)}</li>)}</ul>
        </div>}
        {items.length > 0 && <section>
          <h3 className="mb-1 px-3 text-13 font-medium text-[var(--text-primary)]">{t(`${key}.${isPending ? 'pendingList' : 'moveList'}`)}</h3>
          {items.map(renderTask)}
        </section>}
        {details.unchanged.length > 0 && <section>
          <Button type="button" data-settings-search-action="Expands or collapses the list of tasks that will not move; changes no settings" size="sm" tone="quiet" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
            className="h-auto w-full justify-between whitespace-normal py-2 text-left text-12">
            <span>{t(`${key}.unchanged`, { count: details.unchanged.length, reasons: details.unchangedCounts
              .map(item => t(`${key}.unchangedCount.${item.reason}`, { count: item.count })).join(t('commonUi.listSeparator')) })}</span>
            <ChevronRight aria-hidden size={14} className={expanded ? 'shrink-0 rotate-90' : 'shrink-0'} />
          </Button>
          {expanded && details.unchanged.map(renderTask)}
        </section>}
        <p className="text-12 leading-[1.45] text-[var(--text-secondary)]">{t(`${key}.older`, { count: details.older })}</p>
      </div>
    </ProviderTaskListPanel>}
  </>;
}
