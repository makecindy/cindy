import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Check, CircleCheck, Clock } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { UnderlineTabs } from '@/components/ui/underline-tabs';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { toast } from '@/lib/toast';
import { useProviders } from '@/hooks/useProviders';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useModelGroupsTarget } from '@/features/model-groups/modelGroupsTarget';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { modelGroupCandidateKey, modelGroupSourceKey, modelGroupWeight, type ModelGroupAlignmentActivityWindow, type ModelGroupAlignmentDetails, type ModelGroupAlignmentPlanView, type ModelGroupAlignmentTaskView, type ModelGroupRoute, type ModelGroupSourceRoute, type ModelGroupStrategy } from '../../../shared/modelGroups';
import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import { describeProviderTaskTarget, localProviderTaskIndex, recordedProviderTaskSource, type ProviderTaskRouteIndex } from './providerTaskRows';
import { ProviderTaskListPanel } from './ProviderTasksInUse';

const key = 'modelGroups.alignment';
const activityWindows = ['1', '3', '7'] as const;
type AlignmentSourceDisplay = { title: string; detail?: string };
type AlignmentSourceDisplays = ReadonlyMap<string, AlignmentSourceDisplay>;

export function alignmentSourceDisplay(label: string, deviceName?: string): AlignmentSourceDisplay {
  const suffix = deviceName ? ` · ${deviceName}` : '';
  return suffix && label.endsWith(suffix) && label.length > suffix.length
    ? { title: label.slice(0, -suffix.length), detail: deviceName }
    : { title: label };
}

type AlignmentTaskPhase = 'proposed' | 'pending' | 'unchanged';

function AlignmentTaskButton({ sessionId, phase, onClose, children }: {
  sessionId: string;
  phase: AlignmentTaskPhase;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const navigate = useNavigate();
  return <button type="button" data-alignment-task-row={phase} data-alignment-session={sessionId}
    data-settings-search-action="Opens this task; changes no setting"
    onClick={() => void resolveSessionRoute(sessionId).then(route => { onClose(); navigate(route); })}
    className="flex w-full min-w-0 items-center justify-between gap-2 px-3.5 py-2.5 text-start hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]">
    {children}
  </button>;
}

function AlignmentSources({ sources, labels, sourceDisplay, scheduled, retiring }: {
  sources: ModelGroupAlignmentDetails['sources'];
  labels: ReadonlyMap<string, string>;
  sourceDisplay?: AlignmentSourceDisplays;
  scheduled: boolean;
  retiring: boolean;
}) {
  const { t } = useTranslation();
  const compact = sources.length > 3;
  const showDetails = !compact && sources.some(source => sourceDisplay?.get(source.key)?.detail);
  const border = scheduled ? 'border-solid bg-[var(--surface-elevated)]' : 'border-dashed';
  return <ul data-alignment-source-changes={compact ? 'list' : 'cards'}
    aria-label={t('modelGroups.settings.sources')}
    className={compact ? `divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] ${border}`
      : 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,136px),1fr))] gap-2.5'}>
    {sources.map(source => {
      const difference = source.projected - source.actual;
      const queueKey = difference > 0 ? 'queuedIn' : difference < 0 ? 'queuedOut' : 'queueUnchanged';
      const display = sourceDisplay?.get(source.key);
      const label = labels.get(source.key) ?? display?.title ?? t(`${key}.sourceUnknown`);
      return <li key={source.key} className={compact
        ? 'flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1'
        : `flex min-w-0 flex-col justify-between rounded-xl border border-[var(--border-default)] px-3.5 py-2.5 ${border}`}>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className={compact ? 'truncate text-12 text-[var(--text-secondary)]'
              : 'truncate text-13 font-medium leading-[1.3] text-[var(--text-primary)]'} title={label}>
              {compact ? label : display?.title ?? label}
            </span>
            {scheduled ? difference
              ? <Clock size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
              : <CircleCheck size={12} aria-hidden className="shrink-0 text-[var(--status-success)]" />
              : retiring && <Badge size="xs" className="shrink-0">{t(`${key}.disabledBadge`)}</Badge>}
          </div>
          {showDetails && <span className="mt-0.5 block min-h-[15px] truncate text-11 leading-[1.35] text-[var(--text-tertiary)]"
            title={display?.detail}>{display?.detail}</span>}
        </div>
        <div className={compact ? 'flex flex-wrap items-center gap-x-2 tabular-nums' : 'mt-1 tabular-nums'}>
          <span className="flex items-center gap-2">
            {!scheduled && <span className="flex items-center gap-2 text-14 text-[var(--text-secondary)]">
              {source.actual}<ArrowRight size={12} aria-hidden />
            </span>}
            <span data-alignment-source-target className="text-16 font-medium text-[var(--text-primary)]">{t(`${key}.taskCount`, { count: source.projected })}</span>
            {!scheduled && difference !== 0 && <Badge size="xs" tone={difference > 0 ? 'neutral' : 'outline'} className="ml-auto tabular-nums">
              {difference > 0 ? '+' : '−'}{Math.abs(difference)}
            </Badge>}
          </span>
          {scheduled && <span data-alignment-source-queue className="block text-12 text-[var(--text-secondary)]">
            {t(`${key}.${queueKey}`, { actual: source.actual, count: Math.abs(difference) })}
          </span>}
        </div>
      </li>;
    })}
  </ul>;
}

function AlignmentTaskList({ tasks, heading, hint, renderTask }: {
  tasks: ModelGroupAlignmentTaskView[];
  heading: string;
  hint?: string;
  renderTask: (task: ModelGroupAlignmentTaskView) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const remaining = tasks.length - 4;
  return <section data-alignment-task-list className="flex flex-col gap-1.5">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <h3 className="text-13 font-medium text-[var(--text-secondary)]">{heading}</h3>
      {hint && <span className="text-11 text-[var(--text-secondary)]">{hint}</span>}
    </div>
    <div className="divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      {(expanded ? tasks : tasks.slice(0, 4)).map(renderTask)}
      {remaining > 0 && <Button variant="secondary" tone="quiet" size="sm" aria-expanded={expanded}
        data-settings-search-action="Expands or collapses the rest of this task list; changes no setting"
        className="w-full rounded-b-xl rounded-t-none" onClick={() => setExpanded(value => !value)}>
        {t(`${key}.${expanded ? 'collapseTasks' : 'expandTasks'}`, { count: remaining })}
      </Button>}
    </div>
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

function alignmentRevision(revision: object): string | object {
  const sourceRoute = 'sources' in revision && Array.isArray(revision.sources) ? revision as ModelGroupSourceRoute : null;
  const modelRoute = 'candidates' in revision && Array.isArray(revision.candidates) ? revision as ModelGroupRoute : null;
  const route = sourceRoute ?? modelRoute;
  if (!route) return revision;
  const exceptions = route.exceptions?.map(({ when, use }) => when.type === 'hours'
    ? [when.type, when.from, when.to, when.days, use === 'vision' ? use : use.routeId]
    : [when.type]);
  return JSON.stringify([
    route.strategy, route.autoSwitch !== false, route.reservePercent, route.effort, exceptions ?? [],
    sourceRoute?.sources.map(source => [
      modelGroupSourceKey(source), !!source.off, modelGroupWeight(source.weight), source.tier ?? 'primary',
      !!source.sameModelsOnly, !!source.allowCredits,
    ]),
    sourceRoute?.accountSettings?.map(account => [
      modelGroupSourceKey(account), account.off, account.weight, account.tier, account.allowCredits,
    ]) ?? [],
    sourceRoute?.sourceOrder ?? [],
    modelRoute?.candidates.map(candidate => [
      modelGroupCandidateKey(candidate), !!candidate.off, modelGroupWeight(candidate.weight), candidate.tier ?? 'primary',
      candidate.effort, !!candidate.allowCredits, candidate.via && [
        candidate.via.key, candidate.via.strategy, candidate.via.weight, candidate.via.tier, candidate.via.reservePercent,
      ],
    ]),
  ]);
}

export function ModelGroupAlignment({ routeId, strategy, revision, sourceLabels, sourceDisplay, taskRouteIndex }: {
  routeId: string; strategy: ModelGroupStrategy; revision: object; sourceLabels: ReadonlyMap<string, string>; sourceDisplay?: AlignmentSourceDisplays; taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  const remoteTarget = useModelGroupsTarget();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  if (remoteTarget || (strategy !== 'weighted' && strategy !== 'rotate')) return null;
  const storageKey = `cindy:modelGroupAlignmentActivity:${encodeURIComponent(owner.dataOwnerId ?? '')}:${encodeURIComponent(routeId)}`;
  return <AlignmentEntry key={JSON.stringify([storageKey, owner.generation])} storageKey={storageKey} routeId={routeId} revision={alignmentRevision(revision)}
    sourceLabels={sourceLabels} sourceDisplay={sourceDisplay} taskRouteIndex={taskRouteIndex} />;
}

function AlignmentEntry({ storageKey, routeId, revision, sourceLabels, sourceDisplay, taskRouteIndex }: {
  storageKey: string; routeId: string; revision: string | object; sourceLabels: ReadonlyMap<string, string>; sourceDisplay?: AlignmentSourceDisplays; taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  const { t } = useTranslation();
  const shown = useWindowShown();
  const { providers } = useProviders();
  const index = taskRouteIndex ?? localProviderTaskIndex(providers, '', null);
  const [activityWindow, setActivityWindow] = useState(() => readActivityWindow(storageKey));
  const [result, setResult] = useState<{ revision: string | object | null; activityWindow: ModelGroupAlignmentActivityWindow; plan: ModelGroupAlignmentPlanView | null } | null>(null);
  const plan = result?.plan;
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const isStale = loading || result?.revision !== revision || result.activityWindow !== activityWindow;
  const [error, setError] = useState(false);
  const [tab, setTab] = useState<'ratio' | 'retiring'>('ratio');
  const tabsId = useId();
  const returnFocus = useRef<HTMLButtonElement>(null);
  const scrollNode = useRef<HTMLDivElement | null>(null);
  const attachScrollNode = useCallback((node: HTMLDivElement | null) => { scrollNode.current = node; }, []);
  const epoch = useRef(0);
  const inMutation = useRef(false);
  const stale = useRef(isStale);
  stale.current = isStale;
  const api = window.electronAPI?.modelGroups;
  const refresh = useCallback(async (mode: 'hard' | 'silent') => {
    const hard = mode === 'hard';
    if (!api?.alignmentPlan || inMutation.current || (!hard && stale.current)) return;
    const request = ++epoch.current;
    const owner = getDataOwnerGeneration();
    const current = () => epoch.current === request && isDataOwnerGenerationCurrent(owner);
    if (hard) setLoading(true);
    try {
      const next = await api.alignmentPlan({ routeId, activityWindow });
      if (current()) setResult(previous => previous?.revision === revision && previous.activityWindow === activityWindow
        && JSON.stringify(previous.plan) === JSON.stringify(next) ? previous : { revision, activityWindow, plan: next });
    } catch {
      if (hard && current()) setError(true);
    } finally {
      if (hard && current()) setLoading(false);
    }
  }, [activityWindow, api, revision, routeId]);

  useEffect(() => {
    if (!shown || !api?.alignmentPlan) return;
    void refresh(stale.current ? 'hard' : 'silent');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offPatch = window.electronAPI?.localDb?.sessionsPush?.onPatched(({ patch }, owner) => {
      if (!isDataOwnerPushCurrent(owner) || !('modelGroupBinding' in patch || 'lastActivityAt' in patch
        || 'lastTurnEndedAt' in patch || 'activeTurnStartedAt' in patch || 'archivedAt' in patch)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void refresh('silent'); }, 1000);
    });
    return () => { epoch.current++; clearTimeout(timer); offPatch?.(); };
  }, [api, refresh, refreshVersion, shown]);

  const details = plan?.details;
  const pending = details?.pending ?? [];
  const proposed = details?.proposed ?? [];
  const unchanged = details?.unchanged ?? [];
  const enabledSources = details?.sources.filter(source => !source.retiring) ?? [];
  const disabledSources = details?.sources.filter(source => source.retiring && source.actual > 0) ?? [];
  const retiringKeys = new Set(details?.sources.filter(source => source.retiring).map(source => source.key));
  const isRetiring = (task: ModelGroupAlignmentTaskView) => task.fromDisabledSource || (task.source && retiringKeys.has(task.source));
  const ratio = { proposed: proposed.filter(task => !isRetiring(task)), pending: pending.filter(task => !isRetiring(task)),
    unchanged: unchanged.filter(task => !isRetiring(task)) };
  const retiring = { proposed: proposed.filter(isRetiring), pending: pending.filter(isRetiring), unchanged: unchanged.filter(isRetiring) };
  const ratioCount = ratio.proposed.length + ratio.pending.length;
  const retiringCount = retiring.proposed.length + retiring.pending.length;
  const hasRetiring = retiringCount > 0 || disabledSources.length > 0 || retiring.unchanged.length > 0;
  const hasRatio = ratioCount > 0 || ratio.unchanged.length > 0;
  const showTabs = hasRatio && hasRetiring;
  const activeTab = showTabs ? tab : hasRetiring ? 'retiring' : 'ratio';
  const active = activeTab === 'ratio' ? ratio : retiring;
  const moving = plan?.moves.length ?? 0;
  const hasPending = pending.length > 0;
  const applied = !moving && hasPending;
  const blocked = !!plan?.blocked.length;
  const blockedReason = plan?.blocked.map(reason => t(`${key}.stay.${reason}`)).join(t('commonUi.listSeparator'));
  const activeBlocked = showTabs
    ? [...new Set(active.unchanged.flatMap(task => task.stayReason && plan?.blocked.some(reason => reason === task.stayReason) ? [task.stayReason] : []))]
      .map(reason => t(`${key}.stay.${reason}`)).join(t('commonUi.listSeparator'))
    : blockedReason;
  const entry = moving ? t(`${key}.entry`, { count: moving })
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
    setTab('ratio');
    setError(false);
  };
  const mutate = async (action: 'apply' | 'undo') => {
    if (!plan || !details || !api || inMutation.current || isStale || (action === 'apply' ? !moving : !hasPending)) return;
    const owner = getDataOwnerGeneration();
    inMutation.current = true;
    epoch.current++;
    setBusy(true);
    setError(false);
    try {
      if (action === 'undo') {
        for (const planId of new Set(pending.map(task => task.planId))) {
          if (!isDataOwnerGenerationCurrent(owner)) return;
          await api.alignmentUndo({ routeId, planId });
        }
      } else {
        const { pending: scheduled } = await api.alignmentApply({ routeId, planId: plan.planId, activityWindow });
        if (isDataOwnerGenerationCurrent(owner)) toast.success(t(`${key}.applySuccess`, { count: scheduled }), { duration: 4200 });
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) setError(true);
    } finally {
      inMutation.current = false;
      setBusy(false);
      if (isDataOwnerGenerationCurrent(owner)) {
        epoch.current++;
        if (shown && typeof api.alignmentPlan === 'function') setLoading(true);
        setResult(previous => previous && { ...previous, revision: null });
        setRefreshVersion(version => version + 1);
      }
    }
  };
  const showEntry = !!details && (moving > 0 || hasPending || blocked);
  const older = details?.older ? t(`${key}.older`, { count: details.older }) : null;
  const otherComputers = details?.otherComputers
    ? t(`${key}.otherComputers`, { count: details.otherComputers }) : null;
  const sourceName = (source: string | undefined) => source ? sourceLabels.get(source) : undefined;
  const targetDisplay = (target: NonNullable<ModelGroupAlignmentTaskView['destination']>, agentKind: string) => {
    const display = sourceDisplay?.get(target.source);
    const label = sourceName(target.source);
    if (label) return { ...(display ?? { title: label }), label };
    const deviceId = target.agentDeviceId ?? null;
    const description = describeProviderTaskTarget(index, deviceId, { ...target, agentKind, providerId: target.providerId ?? null });
    const source = target.providerId && recordedProviderTaskSource(index, { ...target, providerId: target.providerId, deviceId }, description);
    const fullLabel = (typeof source === 'string' ? source : source ? providerDisplayName(source, t) : undefined)
      || (display && [display.title, display.detail].filter(Boolean).join(' · ')) || target.providerId || t(`${key}.sourceUnknown`);
    return { ...(display ?? alignmentSourceDisplay(fullLabel, deviceId ? index.deviceNames?.get(deviceId) : undefined)), label: fullLabel };
  };
  const renderTask = (task: ModelGroupAlignmentTaskView, phase: AlignmentTaskPhase) => {
    const destination = task.destination;
    const { modelName, engine } = describeProviderTaskTarget(index, null, { ...task, providerId: task.providerId ?? null });
    const engineName = engine?.name ?? modelGroupHarnessLabel(task.agentKind) ?? t('newChat.pluginEngines.genericName');
    const target = destination && targetDisplay(destination, task.agentKind);
    const targetModel = destination?.model.trim()
      ? describeProviderTaskTarget(index, destination.agentDeviceId ?? null, { ...destination, agentKind: task.agentKind, providerId: destination.providerId ?? null }).modelName
      : undefined;
    const nextModel = targetModel && localizedModelName(targetModel, t);
    const targetLabel = [...new Set([nextModel, target?.label].filter(Boolean))].join(' · ');
    const targetPrimary = [...new Set([nextModel, target?.title].filter(Boolean))].join(' · ');
    const TargetIcon = phase === 'pending' ? Clock : ArrowRight;
    const origin = isRetiring(task) ? sourceName(task.source) ?? task.providerId ?? t(`${key}.sourceUnknown`) : undefined;
    const labels = phase === 'proposed' ? [
      ...(isRetiring(task) ? [] : task.reasons?.map(reason => t(`${key}.reason.${reason}`)) ?? []),
      ...(task.running ? [t(`${key}.stay.running`)] : []),
    ] : task.stayReason ? [t(`${key}.stay.${task.stayReason}`)] : [];
    return <AlignmentTaskButton key={task.sessionId} sessionId={task.sessionId} phase={phase} onClose={close}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-13 font-medium text-[var(--text-primary)]">{task.title || t('ccAgent.common.unnamedSession')}</span>
        <span className="flex min-w-0 items-center gap-1 text-11 text-[var(--text-secondary)]">
          {origin && <span className="max-w-[40%] shrink-0 truncate" title={origin}>{origin} ·</span>}
          <span className="min-w-0 truncate" title={localizedModelName(modelName, t)}>{localizedModelName(modelName, t)}</span>
          <span aria-hidden>·</span>
          <VendorIcon vendor={task.agentKind} iconDataUrl={engine?.iconDataUrl} colorClassName="shrink-0" />
          <span className="min-w-0 truncate" title={engineName}>{engineName}</span>
          <span aria-hidden>·</span>
          <span className="shrink-0">{formatSidebarTime(new Date(task.activeAt).toISOString(), t)}</span>
          {labels.map((label, i) => <Badge key={i} size="xs" tone="outline" title={label} className="min-w-0 shrink">
            <span className="truncate">{label}</span>
          </Badge>)}
        </span>
      </span>
      {target && <span title={targetLabel} className="flex max-w-[45%] min-w-0 shrink-0 flex-col items-end gap-0.5 text-right"
        data-provider-task-next-turn={phase === 'pending' ? 'pendingSwitch' : undefined}
        data-provider-task-planned-target={phase === 'proposed' || undefined}>
        <span className={`inline-flex max-w-full items-center gap-1 text-12 leading-[1.35] ${phase === 'pending'
          ? 'text-[var(--text-secondary)]' : 'font-medium text-[var(--text-primary)]'}`}>
          <TargetIcon size={12} aria-hidden className="shrink-0" />
          <span className="truncate">{phase === 'pending' ? t(`${key}.nextTarget`, { target: targetPrimary }) : targetPrimary}</span>
        </span>
        {target.detail && <span className="max-w-full truncate text-11 leading-[1.3] text-[var(--text-tertiary)]">{target.detail}</span>}
      </span>}
    </AlignmentTaskButton>;
  };

  const windowControl = (inDialog = false) => <>
    <span className="text-12 text-[var(--text-secondary)]">{t(`${key}.${inDialog ? 'recentLabel' : 'activityWindow'}`)}</span>
    <SegmentedControl value={activityWindow} onValueChange={selectActivityWindow} density="sm" className="shrink-0" disabled={busy}
      aria-label={t(`${key}.activityWindow`)} data-settings-search-action="Updates the activity range used to preview task moves"
      options={activityWindows.map(value => ({ value, label: t(`${key}.activityDays`, { count: Number(value) }) }))} />
  </>;

  const retireTargets = new Map<string, { name: string; count: number }>();
  const retiringTransfers = [...retiring.proposed, ...retiring.pending];
  for (const { destination, agentKind } of retiringTransfers) {
    if (!destination) continue;
    const name = targetDisplay(destination, agentKind).label;
    const group = destination.source || name;
    const previous = retireTargets.get(group);
    retireTargets.set(group, { name, count: (previous?.count ?? 0) + 1 });
  }
  const destinations = [...retireTargets.values()].map(({ name, count }) => t(`${key}.destinationCount`, { name, count })
    .replace(/([（(][^()（）]*[）)])$/u, part => part.replaceAll(' ', '\u00a0')));
  const ratioLabel = details?.targetRatio.join(':');
  const separator = t('commonUi.listSeparator');
  const targetList = destinations.length === 2
    ? t(`${key}.destinationPair`, { first: destinations[0], second: destinations[1] }) : destinations.join(separator);
  const unchangedCounts = new Map<string, number>();
  for (const task of active.unchanged) {
    if (task.stayReason) unchangedCounts.set(task.stayReason, (unchangedCounts.get(task.stayReason) ?? 0) + 1);
  }

  return <>
    <div data-alignment-entry-bar className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">{windowControl()}</div>
      {showEntry && <Button ref={returnFocus} type="button" variant="secondary" tone={applied ? 'quiet' : undefined} size="sm" disabled={busy || loading} title={blockedReason ? `${entry} · ${blockedReason}` : entry}
        aria-haspopup="dialog" data-model-group-alignment-entry={moving ? 'proposed' : hasPending ? 'pending' : 'blocked'}
        data-settings-search-action="Opens a preview of task distribution; changes no setting"
        className="min-w-0 max-w-full px-3 text-12 tabular-nums"
        onClick={() => { setError(false); setOpen(true); void refresh(isStale ? 'hard' : 'silent'); }}>
        {applied && <Check size={14} aria-hidden className="shrink-0 text-[var(--status-success)]" />}
        <span className="truncate">{entry}</span>
      </Button>}
    </div>
    {open && <ProviderTaskListPanel returnFocus={returnFocus} onClose={close} attachScrollNode={attachScrollNode} scrollFocusRef={scrollNode}
      title={applied
        ? <span className="inline-flex flex-wrap items-center gap-2">
          {t(`${key}.pendingTitle`)}
          <Badge size="xs" data-alignment-applied icon={<CircleCheck size={12} />}
            className="bg-[color-mix(in_srgb,var(--status-success)_14%,transparent)] text-[var(--status-success)]">
            {t(`${key}.appliedBadge`)}
          </Badge>
        </span>
        : t(`${key}.activityTitle`)}
      description={applied ? t(`${key}.pendingDescription`, { count: pending.length })
        : moving ? t(`${key}.applyDescription`) : blockedReason || t(`${key}.noMoves`)}
      controls={showTabs && <UnderlineTabs value={activeTab} onValueChange={value => { setTab(value); scrollNode.current?.scrollTo(0, 0); }} aria-label={t(`${key}.activityTitle`)} className="border-b-0 px-5"
        items={[
          { value: 'ratio', label: t(`${key}.ratioTab`), count: <Badge size="xs" className="tabular-nums">{ratioCount}</Badge>, id: `${tabsId}-ratio`, 'aria-controls': tabsId },
          { value: 'retiring', label: t(`${key}.retiringTab`), count: <Badge size="xs" className="tabular-nums">{retiringCount}</Badge>, id: `${tabsId}-retiring`, 'aria-controls': tabsId },
        ]} />}
      footer={<div className="alignment-plan-actions flex flex-wrap items-center justify-between gap-2 px-5 py-3">
        {error && <p role="alert" className="basis-full text-12 text-[var(--text-danger)]">{t(`${key}.error`)}</p>}
        <span className="text-12 tabular-nums text-[var(--text-secondary)]">
          {showTabs && t(`${key}.footerCounts`, { ratio: ratioCount, retiring: retiringCount })}
        </span>
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          {isStale && !loading && !busy && <Button data-settings-search-action="Retries loading the alignment plan; changes no setting"
            size="sm" variant="secondary" disabled={busy || loading} onClick={() => { setError(false); void refresh('hard'); }}>{t('commonUi.retry')}</Button>}
          {hasPending && <Button data-settings-search-action="Cancels this route's pending task moves without changing route settings" size="sm" variant="secondary" disabled={busy || isStale} onClick={() => void mutate('undo')}>{t(`${key}.undo`)}</Button>}
          <Button data-settings-search-action="Closes the alignment dialog without applying or undoing moves; changes no settings" size="sm" variant={moving ? 'secondary' : 'primary'} disabled={busy} onClick={close}>{t(`${key}.${moving ? 'cancel' : 'close'}`)}</Button>
          {moving > 0 && <Button data-settings-search-action="Schedules the proposed task moves for their next messages without changing route settings" size="sm" variant="cta" disabled={busy || isStale} onClick={() => void mutate('apply')}>
            {showTabs ? t(`${key}.applyAll`, { count: moving }) : t(`${key}.apply`)}
          </Button>}
        </div>
      </div>}>
      {details && <div id={tabsId} role={showTabs ? 'tabpanel' : undefined} aria-labelledby={showTabs ? `${tabsId}-${activeTab}` : undefined}
        data-alignment-active-tab={activeTab} aria-busy={isStale || busy} inert={isStale || busy}
        className={`alignment-plan-body flex flex-col gap-4 px-5 py-4 ${isStale || busy ? 'pointer-events-none opacity-60' : ''}`}>
        {activeTab === 'ratio' ? <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">{windowControl(true)}</div>
            {!!ratioLabel && <span className="text-12 tabular-nums text-[var(--text-secondary)]">
              {t(`${key}.ratioSummary`, { ratio: ratioLabel, count: enabledSources.reduce((sum, source) => sum + source.actual, 0) })}
            </span>}
          </div>
          <AlignmentSources sources={enabledSources} labels={sourceLabels} sourceDisplay={sourceDisplay} scheduled={applied} retiring={false} />
        </> : <>
          <p className="break-words text-12 text-[var(--text-secondary)]" data-alignment-retiring-summary>
            {targetList ? t(`${key}.${applied ? 'retiringSummaryApplied' : hasPending ? 'retiringSummaryMixed' : 'retiringSummary'}`,
              { ratio: ratioLabel, count: retiringTransfers.length, destinations: targetList }) : t(`${key}.retiringNoTarget`)}
          </p>
          <AlignmentSources sources={disabledSources} labels={sourceLabels} sourceDisplay={sourceDisplay} scheduled={applied} retiring />
        </>}
        {activeBlocked && (moving > 0 || applied) && <p className="text-12 text-[var(--text-secondary)]">{activeBlocked}</p>}
        {active.proposed.length > 0 && <AlignmentTaskList key={`${activeTab}-proposed-${result?.activityWindow}`}
          tasks={active.proposed} heading={hasPending ? t(`${key}.newMoves`, { count: active.proposed.length })
            : t(`${key}.${activeTab === 'ratio' ? 'ratioList' : 'retiringList'}`)}
          hint={t(`${key}.${activeTab === 'ratio' ? 'ratioHint' : 'retiringHint'}`)}
          renderTask={task => renderTask(task, 'proposed')} />}
        {active.pending.length > 0 && <AlignmentTaskList key={`${activeTab}-pending`} tasks={active.pending}
          heading={applied ? t(`${key}.pendingHeading`) : t(`${key}.pendingList`, { count: active.pending.length })}
          hint={t(`${key}.waiting`)} renderTask={task => renderTask(task, 'pending')} />}
        {active.unchanged.length > 0 && <details key={activeTab}
          className="text-12 text-[var(--text-secondary)]">
          <summary className="cursor-pointer rounded py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
            {t(`${key}.unchanged`, { count: active.unchanged.length, reasons: [...unchangedCounts]
              .map(([reason, count]) => t(`${key}.unchangedCount.${reason}`, { count })).join(separator) })}
          </summary>
          <div className="divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)]">
            {active.unchanged.map(task => renderTask(task, 'unchanged'))}
          </div>
        </details>}
        {((activeTab === 'ratio' && older) || otherComputers) && <p className="text-12 leading-[1.45] text-[var(--text-secondary)]" data-alignment-scope-note>
          {[activeTab === 'ratio' ? older : null, otherComputers].filter(Boolean).join(older?.endsWith('。') ? '' : ' ')}
        </p>}
      </div>}
    </ProviderTaskListPanel>}
  </>;
}
