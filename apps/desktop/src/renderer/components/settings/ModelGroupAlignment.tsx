import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, ChevronRight } from 'lucide-react';
import { useProviders } from '@/hooks/useProviders';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useModelGroupsTarget } from '@/features/model-groups/modelGroupsTarget';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ModelGroupAlignmentActivityWindow, ModelGroupAlignmentPlanView, ModelGroupAlignmentTaskView, ModelGroupStrategy } from '../../../shared/modelGroups';
import { describeProviderTaskTarget, localProviderTaskIndex, type ProviderTaskRouteIndex } from './providerTaskRows';
import { ProviderTaskListPanel, ProviderTaskListRow } from './ProviderTasksInUse';

const key = 'modelGroups.alignment';
const activityWindows = ['1', '3', '7'] as const;

function readActivityWindow(storageKey: string): ModelGroupAlignmentActivityWindow {
  try {
    const value = localStorage.getItem(storageKey);
    if (value === '3' || value === '7') return value;
  } catch {
  }
  return '1';
}

export function ModelGroupAlignment({ routeId, strategy, revision, sourceLabels, taskRouteIndex }: {
  routeId: string; strategy: ModelGroupStrategy; revision: object; sourceLabels: ReadonlyMap<string, string>; taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  const remoteTarget = useModelGroupsTarget();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  if (remoteTarget || (strategy !== 'weighted' && strategy !== 'rotate')) return null;
  const storageKey = `cindy:modelGroupAlignmentActivity:${encodeURIComponent(owner.dataOwnerId ?? '')}:${encodeURIComponent(routeId)}`;
  return <AlignmentEntry key={JSON.stringify([storageKey, owner.generation])} storageKey={storageKey} routeId={routeId} revision={revision}
    sourceLabels={sourceLabels} taskRouteIndex={taskRouteIndex} />;
}

function AlignmentEntry({ storageKey, routeId, revision, sourceLabels, taskRouteIndex }: {
  storageKey: string; routeId: string; revision: object; sourceLabels: ReadonlyMap<string, string>; taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  const { t } = useTranslation();
  const shown = useWindowShown();
  const { providers } = useProviders();
  const index = taskRouteIndex ?? localProviderTaskIndex(providers, '', null);
  const [activityWindow, setActivityWindow] = useState(() => readActivityWindow(storageKey));
  const [result, setResult] = useState<{ revision: object; activityWindow: ModelGroupAlignmentActivityWindow; plan: ModelGroupAlignmentPlanView | null } | null>(null);
  const plan = result?.revision === revision && result.activityWindow === activityWindow ? result.plan : null;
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
      const next = await api.alignmentPlan({ routeId, activityWindow });
      if (current()) setResult({ revision, activityWindow, plan: next });
    } catch {
      if (current()) setError(true);
    } finally {
      if (current()) setLoading(false);
    }
  }, [activityWindow, api, revision, routeId]);

  useEffect(() => {
    if (!shown || !api?.alignmentPlan) return;
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offPatch = window.electronAPI?.localDb?.sessionsPush?.onPatched(({ patch }, owner) => {
      if (!isDataOwnerPushCurrent(owner) || !('modelGroupBinding' in patch || 'lastActivityAt' in patch
        || 'lastTurnEndedAt' in patch || 'activeTurnStartedAt' in patch || 'archivedAt' in patch)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh(); }, 250);
    });
    return () => { epoch.current++; clearTimeout(timer); offPatch?.(); };
  }, [api, refresh, shown]);

  const details = plan?.details;
  const pending = details?.pending ?? [];
  const moveCount = plan?.moves.length ?? 0;
  const hasPending = pending.length > 0;
  const blocked = !!plan?.blocked.length;
  const blockedReason = plan?.blocked.map(reason => t(`${key}.stay.${reason}`)).join(t('commonUi.listSeparator'));
  const entry = moveCount > 0 ? t(`${key}.entry`, { count: moveCount })
    : hasPending ? t(`${key}.pendingEntry`, { count: pending.length }) : t(`${key}.activityTitle`);
  const selectActivityWindow = (value: ModelGroupAlignmentActivityWindow) => {
    if (value === activityWindow || inMutation.current) return;
    epoch.current++;
    setLoading(true);
    setError(false);
    setActivityWindow(value);
    try {
      localStorage.setItem(storageKey, activityWindows.find(window => window === value) ?? '1');
    } catch {
    }
  };
  const close = () => {
    if (inMutation.current) return;
    setOpen(false);
    setExpanded(false);
    setError(false);
  };
  const mutate = async (action: 'apply' | 'undo') => {
    if (!plan || !details || !api || inMutation.current || loading || (action === 'apply' && !moveCount)) return;
    const owner = getDataOwnerGeneration();
    inMutation.current = true;
    setBusy(true);
    setError(false);
    try {
      if (action === 'undo') {
        for (const planId of new Set(pending.map(task => task.planId))) {
          if (!isDataOwnerGenerationCurrent(owner)) return;
          await api.alignmentUndo({ routeId, planId });
        }
      } else await api.alignmentApply({ routeId, planId: plan.planId, activityWindow });
      if (isDataOwnerGenerationCurrent(owner)) { setOpen(false); setExpanded(false); }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) setError(true);
    } finally {
      inMutation.current = false;
      setBusy(false);
      if (isDataOwnerGenerationCurrent(owner)) void refresh();
    }
  };
  const showEntry = !!details && (moveCount > 0 || hasPending || blocked);
  const otherComputers = details?.otherComputers
    ? t(`${key}.otherComputers`, { count: details.otherComputers }) : null;
  const renderTask = (task: ModelGroupAlignmentTaskView, phase: 'proposed' | 'pending' | 'unchanged') => {
    const destination = task.destination;
    const destinationDevice = destination?.agentDeviceId ?? null;
    const destinationCatalog = destinationDevice ? index.remote.get(destinationDevice)?.providers ?? [] : index.local;
    const { modelName, engine } = describeProviderTaskTarget(index, index.local, null, { ...task, providerId: task.providerId ?? null });
    const statusText = task.stayReason ? t(`${key}.stay.${task.stayReason}`)
      : phase === 'pending' ? t(`${key}.waiting`)
        : task.reasons?.length ? task.reasons.map(reason => t(`${key}.reason.${reason}`)).join(' · ') : undefined;
    return <ProviderTaskListRow key={task.sessionId} fallback={task} statusText={statusText} planned={phase === 'proposed'} onClose={close}
      row={{ status: task.running ? 'running' : 'idle', activityAt: new Date(task.activeAt).toISOString(), agentKind: task.agentKind, modelName, pluginEngine: engine,
        ...(destination ? { nextTurn: { kind: 'pendingSwitch', modelName: describeProviderTaskTarget(index, destinationCatalog, destinationDevice, { ...destination, agentKind: task.agentKind, providerId: destination.providerId ?? null }).modelName,
          source: sourceLabels.get(destination.source) ?? destination.providerId ?? t(`${key}.sourceUnknown`) } } : {}) }} />;
  };

  return <>
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-12 text-[var(--text-secondary)]">{t(`${key}.activityWindow`)}</span>
        <SegmentedControl value={activityWindow} onValueChange={selectActivityWindow} density="sm" className="shrink-0" disabled={busy}
          aria-label={t(`${key}.activityWindow`)} data-settings-search-action="Updates the activity range used to preview task moves"
          options={activityWindows.map(value => ({ value, label: t(`${key}.activityDays`, { count: Number(value) }) }))} />
      </div>
      {showEntry && <Button ref={returnFocus} type="button" variant="secondary" size="sm" title={blockedReason ? `${entry} · ${blockedReason}` : entry}
        aria-haspopup="dialog" data-model-group-alignment-entry={moveCount ? 'proposed' : hasPending ? 'pending' : 'blocked'}
        data-settings-search-action="Opens a preview of task distribution; changes no setting"
        className="min-w-0 max-w-full px-3 text-12 tabular-nums"
        onClick={() => { setError(false); setOpen(true); void refresh(); }}>
        <span className="truncate">{entry}</span>
      </Button>}
    </div>
    {open && <ProviderTaskListPanel returnFocus={returnFocus} onClose={close}
      title={moveCount ? t(`${key}.title`, { count: moveCount }) : t(`${key}.${hasPending ? 'pendingTitle' : 'activityTitle'}`)}
      description={moveCount || !hasPending ? t(`${key}.applyDescription`) : t(`${key}.pendingDescription`, { count: pending.length })}
      controls={<p className="px-5 pb-3 text-12 text-[var(--text-secondary)]">
        {t(`${key}.activityWindow`)} · {t(`${key}.activityDays`, { count: Number(activityWindow) })}
      </p>}
      footer={<div className="flex flex-wrap justify-end gap-2 px-5 py-3">
        {error && <p role="alert" className="basis-full text-12 text-[var(--text-danger)]">{t(`${key}.error`)}</p>}
        {hasPending && <Button data-settings-search-action="Cancels this route's pending task moves without changing route settings" size="sm" variant="secondary" disabled={busy || loading} onClick={() => void mutate('undo')}>{t(`${key}.undo`)}</Button>}
        <Button data-settings-search-action="Closes the alignment dialog without applying or undoing moves; changes no settings" size="sm" variant={moveCount ? 'secondary' : 'cta'} disabled={busy} onClick={close}>{t(`${key}.${moveCount ? 'cancel' : 'close'}`)}</Button>
        {moveCount > 0 && <Button data-settings-search-action="Schedules the proposed task moves for their next messages without changing route settings" size="sm" variant="cta" disabled={busy || loading} onClick={() => void mutate('apply')}>{t(`${key}.apply`)}</Button>}
      </div>}>
      {details && <div aria-busy={loading} className="flex flex-col gap-4 py-4 pl-3 pr-4">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,136px),1fr))] gap-2">
          {details.sources.map(source => <div key={source.key} className="min-w-0 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5">
            <div className="truncate text-12 text-[var(--text-secondary)]" title={sourceLabels.get(source.key)}>{sourceLabels.get(source.key) ?? t(`${key}.sourceUnknown`)}</div>
            <div className="mt-1 flex items-center gap-2 text-15 font-medium tabular-nums text-[var(--text-primary)]">
              <span>{t(`${key}.taskCount`, { count: source.actual })}</span><ArrowRight aria-hidden size={13} className="shrink-0 text-[var(--text-tertiary)]" /><span>{t(`${key}.taskCount`, { count: source.projected })}</span>
            </div>
          </div>)}
        </div>
        {blocked && <p className="px-3 text-12 text-[var(--text-secondary)]">
          {blockedReason}
        </p>}
        {moveCount > 0 && <section>
          <h3 className="mb-1 px-3 text-13 font-medium text-[var(--text-primary)]">{t(`${key}.moveList`)}</h3>
          {details.proposed.map(task => renderTask(task, 'proposed'))}
        </section>}
        {hasPending && <section>
          <h3 className="mb-1 px-3 text-13 font-medium text-[var(--text-primary)]">{t(`${key}.pendingList`)}</h3>
          {pending.map(task => renderTask(task, 'pending'))}
        </section>}
        {details.unchanged.length > 0 && <section>
          <Button type="button" data-settings-search-action="Expands or collapses the list of tasks that will not move; changes no settings" size="sm" tone="quiet" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
            className="h-auto w-full justify-between whitespace-normal py-2 text-left text-12">
            <span>{t(`${key}.unchanged`, { count: details.unchanged.length, reasons: details.unchangedCounts
              .map(item => t(`${key}.unchangedCount.${item.reason}`, { count: item.count })).join(t('commonUi.listSeparator')) })}</span>
            <ChevronRight aria-hidden size={14} className={expanded ? 'shrink-0 rotate-90' : 'shrink-0'} />
          </Button>
          {expanded && details.unchanged.map(task => renderTask(task, 'unchanged'))}
        </section>}
        {(details.older > 0 || otherComputers) && <p className="text-12 leading-[1.45] text-[var(--text-secondary)]">
          {[details.older > 0 ? t(`${key}.older`, { count: details.older }) : null, otherComputers].filter(Boolean).join(' · ')}
        </p>}
      </div>}
    </ProviderTaskListPanel>}
  </>;
}
