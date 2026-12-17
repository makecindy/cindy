import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { useProviders } from '@/hooks/useProviders';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useModelGroupsTarget } from '@/features/model-groups/modelGroupsTarget';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ModelGroupAlignmentActivityWindow, ModelGroupAlignmentDetails, ModelGroupAlignmentPlanView, ModelGroupAlignmentTaskView, ModelGroupStrategy } from '../../../shared/modelGroups';
import { describeProviderTaskTarget, localProviderTaskIndex, recordedProviderTaskSource, type ProviderTaskRouteIndex } from './providerTaskRows';
import { ProviderTaskListPanel, ProviderTaskListRow } from './ProviderTasksInUse';

const key = 'modelGroups.alignment';
const activityWindows = ['1', '3', '7'] as const;

function AlignmentSources({ sources, labels, showRange, showAll = false }: {
  sources: ModelGroupAlignmentDetails['sources'];
  labels: ReadonlyMap<string, string>;
  showRange: boolean;
  showAll?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const unchangedId = useId();
  const changed = showAll ? sources : sources.filter(source => source.actual !== source.projected);
  const unchanged = showAll ? [] : sources.filter(source => source.actual === source.projected);
  const compact = changed.length > 3;
  const labelOf = (id: string) => labels.get(id) ?? t(`${key}.sourceUnknown`);
  return <section className="alignment-source-summary flex flex-col gap-1.5" aria-label={t('modelGroups.settings.sources')}>
    {showRange && <h3 className="shrink-0 text-12 text-[var(--text-secondary)]">{t(`${key}.rangeSources`)}</h3>}
    {changed.length > 0 && <ul data-alignment-source-changes={compact ? 'list' : 'cards'} tabIndex={0}
      className={`alignment-source-changes min-h-0 overflow-y-auto rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] ${compact
        ? 'divide-y divide-[var(--border-default)] border border-[var(--border-default)] [scrollbar-gutter:stable]'
        : 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,136px),1fr))] gap-2'}`}>
      {changed.map(source => <li key={source.key} className={compact ? 'flex min-h-7 items-center justify-between gap-3 px-3' : 'min-w-0 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2'}>
        <span className="block min-w-0 truncate text-12 text-[var(--text-secondary)]" title={labelOf(source.key)}>{labelOf(source.key)}</span>
        <span className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums text-[var(--text-primary)] ${compact ? 'text-12' : 'mt-1 text-15 font-medium'}`}>
          <span>{compact ? source.actual : t(`${key}.taskCount`, { count: source.actual })}</span>
          <span className="text-[var(--text-tertiary)]">→</span>
          <span>{compact ? source.projected : t(`${key}.taskCount`, { count: source.projected })}</span>
        </span>
      </li>)}
    </ul>}
    {unchanged.length > 0 && <>
      <button type="button" data-alignment-unchanged-sources aria-expanded={expanded} aria-controls={unchangedId}
        data-settings-search-action="Expands or collapses the sources whose task counts do not change; changes no setting"
        onClick={() => setExpanded(value => !value)}
        className="flex min-h-7 w-fit shrink-0 cursor-pointer items-center gap-1 rounded px-2 text-left text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
        <ChevronRight size={14} aria-hidden className={expanded ? 'shrink-0 rotate-90' : 'shrink-0'} />
        {t(`${key}.unchangedSources`, { count: unchanged.length })}
      </button>
      <ul id={unchangedId} hidden={!expanded} className="alignment-unchanged-sources min-h-0 divide-y divide-[var(--border-default)] overflow-y-auto rounded-lg border border-[var(--border-default)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] [scrollbar-gutter:stable]" tabIndex={0}>
        {unchanged.map(source => <li key={source.key} className="flex min-h-7 items-center justify-between gap-3 px-3 text-12 text-[var(--text-secondary)]">
          <span className="min-w-0 truncate" title={labelOf(source.key)}>{labelOf(source.key)}</span>
          <span className="shrink-0 tabular-nums">{t(`${key}.taskCount`, { count: source.actual })}</span>
        </li>)}
      </ul>
    </>}
  </section>;
}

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
  const disabledMoves = details?.proposed.filter(task => task.fromDisabledSource) ?? [];
  const ratioMoves = details?.proposed.filter(task => !task.fromDisabledSource) ?? [];
  const enabledSources = details?.sources.filter(source => !source.retiring) ?? [];
  const disabledSources = details?.sources.filter(source => source.retiring && source.actual > 0) ?? [];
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
  const older = details?.older ? t(`${key}.older`, { count: details.older }) : null;
  const otherComputers = details?.otherComputers
    ? t(`${key}.otherComputers`, { count: details.otherComputers }) : null;
  const renderTask = (task: ModelGroupAlignmentTaskView, phase: 'proposed' | 'pending' | 'unchanged') => {
    const destination = task.destination;
    const deviceId = destination?.agentDeviceId ?? null;
    const target = destination && describeProviderTaskTarget(index, deviceId, { ...destination, agentKind: task.agentKind, providerId: destination.providerId ?? null });
    const fallbackSource = destination && (sourceLabels.get(destination.source) ?? destination.providerId ?? t(`${key}.sourceUnknown`));
    const source = destination?.providerId && target
      ? recordedProviderTaskSource(index, { ...destination, providerId: destination.providerId, deviceId }, target, fallbackSource)
      : fallbackSource;
    const { modelName, engine } = describeProviderTaskTarget(index, null, { ...task, providerId: task.providerId ?? null });
    const statusText = task.stayReason ? t(`${key}.stay.${task.stayReason}`)
      : phase === 'pending' ? t(`${key}.waiting`)
        : task.reasons?.length ? task.reasons.map(reason => t(`${key}.reason.${reason}`)).join(' · ') : undefined;
    return <ProviderTaskListRow key={task.sessionId} fallback={task} statusText={statusText} planned={phase === 'proposed'} onClose={close}
      row={{ status: task.running ? 'running' : 'idle', activityAt: new Date(task.activeAt).toISOString(), agentKind: task.agentKind, modelName, pluginEngine: engine,
        ...(target ? { nextTurn: { kind: 'pendingSwitch', modelName: target.modelName, source } } : {}) }} />;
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
      controls={<p className="alignment-plan-range px-5 pb-3 text-12 text-[var(--text-secondary)]">
        {t(`${key}.activityWindow`)} · {t(`${key}.activityDays`, { count: Number(activityWindow) })}
      </p>}
      footer={<div className="alignment-plan-actions flex flex-wrap justify-end gap-2 px-5 py-3">
        {error && <p role="alert" className="basis-full text-12 text-[var(--text-danger)]">{t(`${key}.error`)}</p>}
        {hasPending && <Button data-settings-search-action="Cancels this route's pending task moves without changing route settings" size="sm" variant="secondary" disabled={busy || loading} onClick={() => void mutate('undo')}>{t(`${key}.undo`)}</Button>}
        <Button data-settings-search-action="Closes the alignment dialog without applying or undoing moves; changes no settings" size="sm" variant={moveCount ? 'secondary' : 'cta'} disabled={busy} onClick={close}>{t(`${key}.${moveCount ? 'cancel' : 'close'}`)}</Button>
        {moveCount > 0 && <Button data-settings-search-action="Schedules the proposed task moves for their next messages without changing route settings" size="sm" variant="cta" disabled={busy || loading} onClick={() => void mutate('apply')}>{t(`${key}.apply`)}</Button>}
      </div>}>
      {details && <div aria-busy={loading} className="alignment-plan-body flex flex-col gap-4 py-4 pl-3 pr-4">
        {(ratioMoves.length > 0 || enabledSources.some(source => source.actual > 0)) &&
          <AlignmentSources sources={enabledSources} labels={sourceLabels} showRange={disabledSources.length > 0} />}
        {blocked && <p className="px-3 text-12 text-[var(--text-secondary)]">
          {blockedReason}
        </p>}
        {ratioMoves.length > 0 && <section data-alignment-ratio-moves>
          <h3 className="mb-1 px-3 text-13 font-medium text-[var(--text-primary)]">{t(`${key}.ratioMoves`, { count: ratioMoves.length })}</h3>
          <div tabIndex={disabledSources.length > 0 ? 0 : undefined}
            className={disabledSources.length ? 'max-h-[min(26dvh,15rem)] overflow-y-auto rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]' : undefined}>
            {ratioMoves.map(task => renderTask(task, 'proposed'))}
          </div>
        </section>}
        {(disabledMoves.length > 0 || disabledSources.length > 0) && <section data-alignment-disabled-moves className="flex flex-col gap-1.5">
          {disabledMoves.length > 0 && <h3 className="px-3 text-13 font-medium text-[var(--text-primary)]">{t(`${key}.disabledMoves`, { count: disabledMoves.length })}</h3>}
          {disabledSources.length > 0 && <AlignmentSources sources={disabledSources} labels={sourceLabels} showRange={false} showAll />}
          {disabledMoves.length > 0 && <div>{disabledMoves.map(task => renderTask(task, 'proposed'))}</div>}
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
        {(older || otherComputers) && <p className="text-12 leading-[1.45] text-[var(--text-secondary)]" data-alignment-scope-note>
          {[older, otherComputers].filter(Boolean).join(older?.endsWith('。') ? '' : ' ')}
        </p>}
      </div>}
    </ProviderTaskListPanel>}
  </>;
}
