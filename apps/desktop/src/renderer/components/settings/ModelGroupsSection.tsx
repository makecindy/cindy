import { RoutingPrivacy, useRoutingAliases } from './routingPrivacy';
import { candidateStatus, sourceQuotaStatus, sourceUsesPoolCredits, sourceQuotaForDisplay, wholeSourceStatus, type SourceAvailabilityContext } from '@/features/model-groups/sourceAvailability';
import { quotaProbes, useLiveSourceQuota, visibleProviderRoutes } from '@/features/model-groups/relationGraph';
import { Activity, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Plus, RefreshCw, Sparkles, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import {
  ModelSelector, ProviderMark, type ModelSelectorProps,
} from '@/components/new-chat/ModelSelector';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { MixedBalanceSummary } from '@/components/new-chat/MixedBalance';
import { referenceBalanceKey, routeBalanceKey, useRouteBalances } from '@/features/model-groups/relationGraph';
import {
  SettingsBlock,
  SettingsCard,
  SettingsPageHeader,
  SettingsPageScope,
  SettingsRow,
  SettingsRowIcon,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import {
  saveModelGroups,
  useModelGroupCandidateNames,
  useModelGroups,
} from '@/features/model-groups/modelGroupsClient';
import { useModelGroupsTarget, useRouteDevices } from '@/features/model-groups/modelGroupsTarget';
import { routeStrategySelectGroups } from '@/features/model-groups/routeStrategyOptions';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { createLogger } from '@/lib/logger';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { pluginEngineHostProviderIdFromProviderId } from '../../../shared/pluginEngines';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import {
  expandMergedSources,
  DEFAULT_MODEL_GROUP_EFFORT,
  DEFAULT_MODEL_GROUP_TIER,
  isMergedRouteSource,
  MODEL_GROUP_EFFORTS,
  MODEL_GROUP_LIMITS,
  MODEL_GROUP_STRATEGIES,
  modelGroupAutoSwitchOn,
  modelGroupCandidateKey,
  modelGroupCandidateRowKey,
  modelGroupRouteEffort,
  modelGroupUniformEffort,
  modelGroupUsesAlignment,
  modelGroupWeight,
  type ModelGroupCandidate,
  type ModelGroupException,
  type ModelGroupRoute,
  type ModelGroupSource,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupSourceRowEdit,
  type ModelGroupSourceRoute,
  type ModelGroupStrategy,
} from '../../../shared/modelGroups';
import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import { alignmentSourceDisplay, ModelGroupAlignment } from './ModelGroupAlignment';
import { ModelGroupRouteExceptions } from './ModelGroupRouteExceptions';
import { ModelGroupRoutePreview } from './ModelGroupRoutePreview';
import {
  ModelSettingsElsewhere,
  ProviderAllocationRows,
  SourceRouteDetail,
  SourceRouteRow,
  useSourceOptions,
} from './ModelGroupsAutoRoutes';
import { describeProviderTaskTarget, recordedProviderTaskSource, type ProviderTaskRouteIndex } from './providerTaskRows';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { modelGroupsSettings } from './ModelGroupsSection.settings-search';
import { ModelGroupsOverview, useModelGroupsOverviewData } from './ModelGroupsOverview';
import { EditableRouteTitle, ReservePercentRow, RouteNoteRow, RouteTypeSection, RouteTypeSelect, RowIconButton, sourceRowClassName, sourceRowHint, SourceCreditsControl, SourcePoolCreditsNote, TierSelect, WeightInput, type RouteKind } from './ModelGroupRowControls';
import { ProviderLink, ProviderOpenerContext, RowDetailLink, type ProviderOpener } from './ProviderLink';
import { orderByKeys, SortableSettingsRows } from './SortableSettingsRows';
import { useSettingsSubpageBack } from './useSettingsEscape';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { useSettingsSectionTarget } from './useSettingsSectionTarget';
import { useSettingsSubpageScroll } from './useSettingsSubpageScroll';

const log = createLogger('ModelGroupsSection');
const EFFORTS = MODEL_GROUP_EFFORTS;
const FOLLOW_ROUTE_EFFORT = '__follow__';

type View = { kind: 'list' } | { kind: 'route' | 'source'; id: string; focusType?: boolean }
  | { kind: 'buddies'; id: string };

const RemoteBuddyModelsPage = lazy(() => import('./RemoteBuddyModelsPage').then((module) => ({ default: module.RemoteBuddyModelsPage })));

const ROUTE_KIND_LABEL = 'px-1 text-12 font-medium leading-[1.33] text-[var(--text-tertiary)]';

interface CandidateMergedMeta {
  owner?: ModelGroupSourceRoute;
  child?: ModelGroupRoute;
  modelName: string;
  name: string;
}

type PickerHome = Pick<NonNullable<ModelSelectorProps['remoteAgent']>, 'homeDeviceId' | 'catalogHostDeviceId'>;

function CandidateSourceEditor({
  merged,
  displayMember,
  displayNames,
  devices,
  home,
  mergedPickerConfig,
  pickerPluginEngines,
  onSelectBuiltIn,
  onSelectPlugin,
  onSelectMerged,
}: {
  merged: CandidateMergedMeta | null;
  displayMember: ModelGroupCandidate;
  displayNames: ReturnType<ReturnType<typeof useModelGroupCandidateNames>>;
  devices: NonNullable<ModelSelectorProps['remoteAgent']>['devices'] | undefined;
  home: PickerHome | null;
  mergedPickerConfig: ModelGroupsConfig;
  pickerPluginEngines: ReturnType<typeof usePickerPluginEngines>;
  onSelectBuiltIn: NonNullable<ModelSelectorProps['onUnifiedSelect']>;
  onSelectPlugin: (selection: PluginEngineSelection) => void | boolean | Promise<boolean>;
  onSelectMerged: NonNullable<NonNullable<ModelSelectorProps['modelGroups']>['onPickMerged']>;
}) {
  const { t } = useTranslation();
  const isPluginEngine = displayMember.agentKind === 'acp';
  const agentDeviceId = displayMember.agentDeviceId ?? null;
  const fallbackModelName = merged ? merged.modelName : displayNames.modelName;
  const activePluginSelection: PluginEngineSelection | null = isPluginEngine
    ? {
        providerId: displayMember.providerId,
        modelId: displayMember.model,
        ...(agentDeviceId ? { deviceId: agentDeviceId } : {}),
      }
    : null;
  const pluginEnginesProp = pickerPluginEngines.hasSources || isPluginEngine
    ? {
        engines: pickerPluginEngines.engines,
        active: activePluginSelection,
        readCatalogue: pickerPluginEngines.readCatalogue,
        onSelect: onSelectPlugin,
      }
    : undefined;
  const resolvedTriggerSource = merged
    ? {
        modelName: merged.modelName,
        sourceName: merged.name,
        ...(displayNames.provider ? { provider: displayNames.provider } : {}),
      }
    : (agentDeviceId || isPluginEngine ? displayNames : undefined);
  return (
    <div className="w-[280px] max-w-full">
      <ModelSelector
        purpose="route-source"
        data-setting-id={modelGroupsSettings.routes.id}
        remoteAgent={(devices || agentDeviceId || home)
          ? { devices: devices ?? [], selectedDeviceId: agentDeviceId, ...home }
          : undefined}
        resolvedTriggerSource={resolvedTriggerSource}
        unknownModelLabel={() => fallbackModelName}
        agentDevice={!merged && agentDeviceId
          ? { deviceId: agentDeviceId, name: devices?.find((device) => device.deviceId === agentDeviceId)?.name ?? null }
          : null}
        vendorKey={displayMember.agentKind === 'acp' ? undefined : displayMember.agentKind}
        modelId={displayMember.agentKind === 'acp' ? '' : displayMember.model}
        currentProviderId={displayMember.agentKind === 'acp' ? undefined : displayMember.providerId}
        effort=""
        onModelChange={() => false}
        onEffortChange={() => undefined}
        configurationEnabled="harness"
        unifiedSelectionPolicy="official"
        triggerVariant="field"
        popoverSide="bottom"
        ariaContext={t('modelGroups.settings.editSource')}
        pluginEngines={pluginEnginesProp}
        modelGroups={{
          config: mergedPickerConfig,
          active: merged?.child ? { type: 'route', id: merged.child.id } : null,
          onSelect: () => undefined,
          onPickMerged: onSelectMerged,
          listMembers: true,
        }}
        onUnifiedSelect={onSelectBuiltIn}
      />
    </div>
  );
}

function routeTypeRedirects(config: ModelGroupsConfig, id: string) {
  const entries: [string, ModelGroupException[] | undefined][] = [
    ...config.routes.filter((route) => !route.parent && route.id !== id).map((route): [string, ModelGroupException[] | undefined] => [route.id, route.exceptions]),
    ...(config.sourceRoutes ?? []).filter((route) => !route.auto).map((route): [string, ModelGroupException[] | undefined] => [route.id, route.exceptions]),
    ...Object.entries(config.autoExceptions ?? {}),
  ];
  return entries.flatMap(([routeId, exceptions]) =>
    (exceptions ?? []).filter((exception) => exception.use !== 'vision' && exception.use.routeId === id)
      .map((exception) => ({ routeId, exception })),
  );
}

export function ModelGroupsSection(props: {
  hideAccounts?: boolean;
  scrollRef?: RefObject<HTMLDivElement | null>;
  focusProvider?: { providerId: string; at: number } | null;
  focusRoute?: { routeId: string; at: number } | null;
  focusBuddyDevice?: { deviceId: string } | null;
  providerOpener?: ProviderOpener | null;
  taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  return (
    <ProviderOpenerContext.Provider value={props.hideAccounts ? null : props.providerOpener ?? null}>
      <ModelGroupsSectionBody hideAccounts={props.hideAccounts} scrollRef={props.scrollRef} focusProvider={props.focusProvider} focusRoute={props.focusRoute}
        focusBuddyDevice={props.focusBuddyDevice} taskRouteIndex={props.taskRouteIndex} />
    </ProviderOpenerContext.Provider>
  );
}

function ModelGroupsSectionBody({ hideAccounts, scrollRef, focusProvider, focusRoute, focusBuddyDevice, taskRouteIndex }: {
  hideAccounts?: boolean;
  scrollRef?: RefObject<HTMLDivElement | null>;
  focusProvider?: { providerId: string; at: number } | null;
  focusRoute?: { routeId: string; at: number } | null;
  focusBuddyDevice?: { deviceId: string } | null;
  taskRouteIndex?: ProviderTaskRouteIndex;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const { config, loaded, loadFailed, retry } = useModelGroups(true, { includeHidden: true });
  const userRoutes = useMemo(() => config.routes.filter((item) => !item.parent), [config]);
  const sourceRoutes = config.sourceRoutes ?? [];
  const rememberedSourceDeviceIds = useMemo(
    () => sourceRoutes.flatMap((item) => item.sources.flatMap((source) => (source.agentDeviceId ? [source.agentDeviceId] : []))),
    [sourceRoutes],
  );
  const configuredSources = useMemo(
    () => [...sourceRoutes.flatMap(route => route.sources), ...userRoutes.flatMap(route => route.candidates)],
    [sourceRoutes, userRoutes],
  );
  const { options: sourceOptions, localProvidersLoaded } = useSourceOptions(rememberedSourceDeviceIds, configuredSources);
  const probes = useMemo(() => quotaProbes(userRoutes, visibleProviderRoutes(config)), [userRoutes, config]);
  const live = useLiveSourceQuota(probes, null, false, true);
  const enabledMergedMembers = useMemo(() => new Map(userRoutes.map(route => {
    const byReference = new Map<string, ModelGroupCandidate[]>();
    for (const member of expandMergedSources(route, config).candidates) {
      if (member.off || !member.via) continue;
      const members = byReference.get(member.via.key);
      if (members) members.push(member);
      else byReference.set(member.via.key, [member]);
    }
    return [route.id, byReference] as const;
  })), [config, userRoutes]);
  const availability = useMemo(() => ({
    candidate: (route: ModelGroupRoute, candidate: ModelGroupCandidate, context?: SourceAvailabilityContext) => {
      if (!candidate.merged) return candidateStatus(route, candidate, sourceOptions, live.traces, t, localProvidersLoaded, context);
      const members = enabledMergedMembers.get(route.id)?.get(modelGroupCandidateKey(candidate));
      if (!members) return t('modelGroups.settings.mergedUnavailable');
      const states = members.map(member => wholeSourceStatus(sourceOptions, member, t, localProvidersLoaded, undefined, {
        ...context, models: [{ id: member.model }],
      }));
      if (states.includes(null)) return null;
      if (states.includes(undefined)) return undefined;
      return states.every(reason => reason === states[0]) ? states[0] : t('modelGroups.settings.temporarilyUnavailable');
    },
    source: (source: ModelGroupSource, context?: SourceAvailabilityContext) => wholeSourceStatus(sourceOptions, source, t, localProvidersLoaded, undefined, context),
  }), [enabledMergedMembers, sourceOptions, localProvidersLoaded, live.traces, t]);
  const allCandidates = useMemo(() => config.routes.flatMap((item) => item.candidates), [config]);
  const namesOf = useModelGroupCandidateNames(allCandidates);
  const target = useModelGroupsTarget();
  const routeDevices = useRouteDevices();
  const pickerHome: PickerHome | null = target
    ? { homeDeviceId: target.deviceId, ...(routeDevices.catalogHostDeviceId ? { catalogHostDeviceId: routeDevices.catalogHostDeviceId } : {}) }
    : null;
  const mergedPickerConfig = useMemo(() => ({ ...config, routes: config.routes.filter((item) => !!item.parent) }), [config]);

  const pickerPluginEngines = usePickerPluginEngines({ enabled: true, hostDeviceId: target?.deviceId });
  const [view, setView] = useState<View>({ kind: 'list' });
  const switchingKindRef = useRef(false);
  const [switchingRouteId, setSwitchingRouteId] = useState<string | null>(null);
  const switchingKind = switchingRouteId !== null;
  const modelInView = view.kind === 'route' ? userRoutes.find((item) => item.id === view.id) : undefined;
  const providerInView = view.kind === 'source' ? sourceRoutes.find((item) => item.id === view.id) : undefined;
  const route = modelInView ?? (view.kind === 'source' && view.id === switchingRouteId && !providerInView
    ? userRoutes.find((item) => item.id === view.id) : undefined);
  const sourceRoute = providerInView ?? (view.kind === 'route' && view.id === switchingRouteId && !modelInView
    ? sourceRoutes.find((item) => item.id === view.id && !item.auto) : undefined);
  const mergedOwnerKey = [...new Set((route?.candidates ?? []).flatMap((candidate) => (candidate.merged ? [modelGroupCandidateKey(candidate)] : [])))].sort().join('\n');
  const mergedBalanceConfig = useMemo<ModelGroupsConfig | null>(() => {
    if (!route || !mergedOwnerKey) return null;
    const mergedCandidates = route.candidates.filter((candidate) => !!candidate.merged);
    const ids = new Set(mergedCandidates.map((candidate) => candidate.merged!.id));
    return {
      ...config,
      routes: [
        { ...route, candidates: mergedCandidates },
        ...config.routes.filter((item) => !!item.parent && ids.has(item.parent.id)),
      ],
      sourceRoutes: (config.sourceRoutes ?? []).filter((item) => ids.has(item.id)),
    };
  }, [config, route, mergedOwnerKey]);
  const mergedBalances = useRouteBalances(mergedBalanceConfig, { enabled: !!mergedBalanceConfig, passiveQuota: true });
  const subpageOpen = !!(route ?? sourceRoute) || (view.kind === 'buddies' && !hideAccounts);
  const overview = useModelGroupsOverviewData(config, live, !subpageOpen);
  const privacy = useRoutingAliases(!!hideAccounts, sourceOptions, config, overview.graph.pools, overview.graph.remotePools);
  const shownView = useRef<string | null>(null);
  const viewKey = view.kind === 'list' ? null : `${view.kind}:${view.id}`;
  useEffect(() => {
    if (subpageOpen) {
      shownView.current = viewKey;
    } else if (viewKey && shownView.current === viewKey) {
      shownView.current = null;
      setView({ kind: 'list' });
    }
  }, [subpageOpen, viewKey]);
  const { entry, activation } = useSettingsSearchNavigation();
  const ownScrollRef = useRef<HTMLDivElement | null>(null);
  useSettingsSectionTarget(entry?.tab === 'model-groups' ? entry.targetId : null, scrollRef ?? ownScrollRef,
    `${entry?.id ?? ''}:${activation}`, entry?.fallbackTargetId);
  const handledEntry = useRef<string | null>(null);
  useEffect(() => {
    const key = entry?.tab === 'model-groups' ? `${entry.id}:${activation}` : null;
    if (!key || handledEntry.current === key) return;
    handledEntry.current = key;
    setView({ kind: 'list' });
  }, [entry, activation]);
  const focusFrame = useRef(0);
  const focusAllocation = useCallback((providerId: string) => {
    const owner = (config.sourceRoutes ?? []).find((item) =>
      !item.hidden && item.sources.some((source) => isMergedRouteSource(source) && !source.agentDeviceId && source.providerId === providerId));
    setView(owner ? { kind: 'source', id: owner.id } : { kind: 'list' });
    const selector = `[data-route-provider="${CSS.escape(providerId)}"]`;
    let tries = 0;
    const find = () => {
      const row = (scrollRef?.current ?? document).querySelector<HTMLElement>(selector);
      if (row) {
        row.scrollIntoView({ block: 'center' });
        (row.matches('button') ? row : row.querySelector<HTMLElement>('[data-provider-link],button'))?.focus({ preventScroll: true });
        return;
      }
      if (++tries < 90) focusFrame.current = requestAnimationFrame(find);
    };
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current = requestAnimationFrame(find);
  }, [config.sourceRoutes, scrollRef]);
  useEffect(() => () => cancelAnimationFrame(focusFrame.current), []);
  const focusAt = focusProvider?.at;
  const handledFocus = useRef<number | null>(null);
  useEffect(() => {
    if (!focusProvider || handledFocus.current === focusProvider.at) return;
    handledFocus.current = focusProvider.at;
    focusAllocation(focusProvider.providerId);
  }, [focusAt]);
  const focusRouteAt = focusRoute?.at;
  const handledRouteFocus = useRef<number | null>(null);
  useEffect(() => {
    if (!focusRoute || !loaded || handledRouteFocus.current === focusRoute.at) return;
    handledRouteFocus.current = focusRoute.at;
    if (userRoutes.some((item) => item.id === focusRoute.routeId)) {
      setView({ kind: 'route', id: focusRoute.routeId });
      return;
    }
    if (sourceRoutes.some((item) => item.id === focusRoute.routeId)) {
      setView({ kind: 'source', id: focusRoute.routeId });
      return;
    }
    const expanded = config.routes.find((item) => item.id === focusRoute.routeId && item.parent);
    if (expanded?.parent && sourceRoutes.some((item) => item.id === expanded.parent!.id)) {
      setView({ kind: 'source', id: expanded.parent.id });
      return;
    }
    setView({ kind: 'list' });
  }, [focusRouteAt, loaded, focusRoute, userRoutes, sourceRoutes, config.routes]);
  const handledBuddyFocus = useRef<typeof focusBuddyDevice>(null);
  useEffect(() => {
    if (!focusBuddyDevice || handledBuddyFocus.current === focusBuddyDevice) return;
    handledBuddyFocus.current = focusBuddyDevice;
    setView({ kind: 'buddies', id: focusBuddyDevice.deviceId });
  }, [focusBuddyDevice]);
  const captureScroll = useSettingsSubpageScroll(scrollRef, subpageOpen ? 1 : 0, activation);

  const save = useCallback(async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit) => {
    try {
      await (target?.save ?? saveModelGroups)(change, rowEdit);
      return true;
    } catch (error) {
      log.warn('save failed', error);
      toast.error(t('modelGroups.settings.saveFailed'));
      return false;
    }
  }, [target, t]);
  const updateRoute = (id: string, patch: (route: ModelGroupRoute) => ModelGroupRoute) =>
    save((latest) => ({ ...latest, routes: latest.routes.map((route) => (route.id === id ? patch(route) : route)) }));

  const strategyGroups = useMemo(() => routeStrategySelectGroups(MODEL_GROUP_STRATEGIES, t), [t]);
  const effortOptions = useMemo(
    () => EFFORTS.map((value) => ({ value, label: t(`effortLevels.${value}`) })),
    [t],
  );
  const sourceEffortOptions = useMemo(
    () => [
      { value: FOLLOW_ROUTE_EFFORT, label: t('modelGroups.settings.sourceEffortFollow') },
      ...effortOptions,
    ],
    [effortOptions, t],
  );
  const routeSummary = (route: ModelGroupRoute) => [
    t('modelGroups.sourceCount', { count: route.candidates.length }),
    t(`modelGroups.strategy.${route.strategy}.title`),
    (() => {
      const uniform = modelGroupUniformEffort(route);
      return uniform
        ? t(`effortLevels.${uniform}`, { defaultValue: uniform })
        : t('modelGroups.picker.customEffort');
    })(),
    route.reservePercent ? t('modelGroups.settings.reservePercent.summary', { percent: route.reservePercent }) : '',
    !privacy && route.note ? route.note.replace(/\s+/g, ' ').trim() : '',
  ].filter(Boolean).join(' · ');

  const openRoute = (id: string) => {
    captureScroll();
    setView({ kind: 'route', id });
  };
  const addRoute = async () => {
    const route: ModelGroupRoute = {
      id: crypto.randomUUID(),
      name: t('modelGroups.settings.newRouteName'),
      strategy: 'expiring',
      effort: DEFAULT_MODEL_GROUP_EFFORT,
      candidates: [],
    };
    if (await save((latest) => ({ ...latest, routes: [...latest.routes, route] }))) openRoute(route.id);
  };
  const switchRouteKind = useCallback(async (id: string, fromKind: RouteKind, toKind: RouteKind, fromKeyboard: boolean) => {
    if (fromKind === toKind || switchingKindRef.current) return;
    switchingKindRef.current = true;
    setSwitchingRouteId(id);
    try {
      let approved: string | undefined;
      const fromView = fromKind === 'model' ? 'route' : 'source';
      const prevViewKey = `${fromView}:${id}`;
      for (;;) {
        const result: {
          status: 'converted' | 'missing' | 'full' | 'confirm';
          impact?: { snapshot: string; redirects: boolean };
        } = { status: 'missing' };
        const ok = await save((latest) => {
          const model = fromKind === 'model' ? latest.routes.find((item) => item.id === id && !item.parent) : undefined;
          const provider = fromKind === 'provider' ? latest.sourceRoutes?.find((item) => item.id === id && !item.auto) : undefined;
          const current = model ?? provider;
          if (!current) return latest;

          const userSourceRoutes = (latest.sourceRoutes ?? []).filter((item) => !item.auto);
          if (
            (toKind === 'provider' && userSourceRoutes.length >= MODEL_GROUP_LIMITS.routes * 2)
            || (toKind === 'model' && latest.routes.filter((item) => !item.parent).length >= MODEL_GROUP_LIMITS.routes)
          ) {
            result.status = 'full';
            return latest;
          }

          const sources = model?.candidates ?? provider?.sources ?? [];
          const redirects = model ? routeTypeRedirects(latest, id) : [];
          if (sources.length || redirects.length) {
            const snapshot = JSON.stringify([sources, redirects]);
            if (approved !== snapshot) {
              result.status = 'confirm';
              result.impact = { snapshot, redirects: redirects.length > 0 };
              return latest;
            }
          }

          result.status = 'converted';
          if (shownView.current === prevViewKey) shownView.current = null;
          const common = {
            id: current.id,
            name: current.name,
            ...(current.note ? { note: current.note } : {}),
            strategy: current.strategy,
            ...(current.autoSwitch === false ? { autoSwitch: false as const } : {}),
            ...(current.reservePercent !== undefined ? { reservePercent: current.reservePercent } : {}),
            ...(current.exceptions?.length ? { exceptions: current.exceptions } : {}),
          };
          if (model) {
            return {
              ...latest,
              routes: latest.routes.filter((item) => item.id !== id),
              sourceRoutes: [...userSourceRoutes, { ...common, sources: [] }],
            };
          }
          return {
            ...latest,
            routes: [...latest.routes, {
              ...common,
              candidates: [],
              effort: provider?.effort ?? DEFAULT_MODEL_GROUP_EFFORT,
            }],
            sourceRoutes: (latest.sourceRoutes ?? []).filter((item) => item.id !== id),
          };
        });
        if (!ok) {
          if (result.status === 'converted' && !shownView.current) shownView.current = prevViewKey;
          return;
        }
        if (result.status === 'confirm' && result.impact) {
          const description = t('modelGroups.settings.switchTypeConfirmDescription');
          if (!await confirm({
            title: t('modelGroups.settings.switchTypeConfirmTitle'),
            description: result.impact.redirects
              ? `${description} ${t('modelGroups.settings.switchTypeConfirmTargetWarning')}`
              : description,
            confirmText: t('modelGroups.settings.switchTypeConfirmAction'),
            cancelText: t('modelGroups.settings.cancel'),
          })) return;
          approved = result.impact.snapshot;
          continue;
        }
        if (result.status === 'full') {
          toast.error(t('modelGroups.settings.saveFailed'));
        } else {
          setView((current) => {
            if (current.kind !== fromView || current.id !== id) return current;
            return result.status === 'converted'
              ? { kind: toKind === 'model' ? 'route' : 'source', id, focusType: fromKeyboard }
              : { kind: 'list' };
          });
        }
        return;
      }
    } finally {
      switchingKindRef.current = false;
      setSwitchingRouteId(null);
    }
  }, [confirm, save, t]);
  const back = () => setView({ kind: 'list' });
  useSettingsSubpageBack(subpageOpen ? back : null);

  let detail: ReactNode = null;
  if (privacy && (sourceRoute || route)) {
    const current = (sourceRoute ?? route)!;
    const models = sourceRoute ? config.routes.filter(item => item.parent?.id === sourceRoute.id) : [];
    detail = (
      <div className="flex flex-col gap-6" data-testid="private-route">
        <SettingsPageHeader title={privacy.route(current.id)} description={t(`modelGroups.strategy.${current.strategy}.title`)}
          onBack={back} backLabel={t('modelGroups.title')} />
        <SettingsCard>
          {sourceRoute?.sources.map((source, index) => (
            <SettingsRow key={index} title={privacy.source(source)}
              lead={<span className="tabular-nums">{index + 1}</span>}
              hint={source.off ? t('modelGroups.why.off') : availability.source(source)} />
          ))}
          {route?.candidates.map((candidate, index) => (
            <SettingsRow key={modelGroupCandidateKey(candidate)} title={privacy.model(namesOf(candidate).modelName)}
              lead={<span className="tabular-nums">{index + 1}</span>}
              hint={[candidate.merged ? privacy.route(candidate.merged.id) : privacy.source(candidate),
                candidate.off ? t('modelGroups.why.off') : availability.candidate(route, candidate)].filter(Boolean).join(' · ')} />
          ))}
        </SettingsCard>
        {models.length > 0 && <SettingsCard>
          {models.map(model => <SettingsRow key={model.id} title={privacy.model(model.name)} tag={model.hidden ? t('modelGroups.auto.hiddenTag') : undefined} />)}
        </SettingsCard>}
      </div>
    );
  } else if (view.kind === 'buddies' && !privacy) {
    detail = (
      <Suspense fallback={null}>
        <RemoteBuddyModelsPage deviceId={view.id} onBack={back} />
      </Suspense>
    );
  } else if (sourceRoute) {
    detail = (
      <SourceRouteDetail
        route={sourceRoute}
        config={config}
        options={sourceOptions}
        localProvidersLoaded={localProvidersLoaded}
        taskRouteIndex={target ? undefined : taskRouteIndex}
        save={save}
        onBack={back}
        switchingKind={switchingKind}
        focusType={view.kind === 'source' && view.focusType}
        onSwitchToModel={sourceRoute.auto ? undefined : (fromKeyboard) => void switchRouteKind(sourceRoute.id, 'provider', 'model', fromKeyboard)}
      />
    );
  } else if (route) {
    const alignmentHint = !target && modelGroupUsesAlignment(route.strategy)
      ? modelGroupAutoSwitchOn(route)
        ? t('modelGroups.settings.sourceOffAlignmentHint')
        : t('modelGroups.settings.sourceOffAlignmentManualHint')
      : null;
    const mergedOf = (candidate: ModelGroupCandidate) => {
      const merged = candidate.merged;
      if (!merged) return null;
      const owner = sourceRoutes.find((item) => item.id === merged.id);
      const child = config.routes.find((item) => item.parent?.id === merged.id && (item.parent.model ?? item.id) === merged.model);
      return { owner, child, modelName: child?.name ?? namesOf(candidate).modelName, name: owner?.name ?? child?.parent?.name ?? namesOf(candidate).sourceName };
    };
    const coveredBy = (candidate: ModelGroupCandidate): string | null => {
      if (candidate.merged) return null;
      for (const row of route.candidates) {
        const merged = mergedOf(row);
        if (!merged?.owner || !merged.child) continue;
        const inside = merged.child.candidates.some((member) => member.agentKind === candidate.agentKind && member.providerId === candidate.providerId
          && member.model === candidate.model && (member.agentDeviceId ?? null) === (candidate.agentDeviceId ?? null)
          && (!candidate.accountId || member.accountId === candidate.accountId));
        if (inside) return merged.name;
      }
      return null;
    };
    const candidateLabel = (candidate: ModelGroupCandidate) => {
      const names = namesOf(candidate);
      const merged = mergedOf(candidate);
      if (merged) return [merged.modelName, merged.name, t('modelGroups.settings.routeTypeProvider')].join(' · ');
      return [names.modelName, names.sourceLabel, names.harnessName ?? modelGroupHarnessLabel(candidate.agentKind)].filter(Boolean).join(' · ');
    };
    const alignmentSourceLabel = (candidate: ModelGroupCandidate) => {
      const merged = mergedOf(candidate);
      if (merged) return merged.name;
      const fallback = namesOf(candidate).sourceLabel;
      if (!taskRouteIndex) return fallback;
      const deviceId = candidate.agentDeviceId ?? null;
      const target = describeProviderTaskTarget(taskRouteIndex, deviceId, candidate);
      const source = recordedProviderTaskSource(taskRouteIndex, { ...candidate, deviceId }, target, fallback);
      return typeof source === 'string' ? source : source ? providerDisplayName(source, t) : fallback;
    };
    const alignmentLabels = new Map(route.candidates.map(candidate => [modelGroupCandidateRowKey(candidate), alignmentSourceLabel(candidate)]));
    const move = (key: string, delta: number) => updateRoute(route.id, (current) => {
      const index = current.candidates.findIndex((item) => modelGroupCandidateKey(item) === key);
      const to = index + delta;
      if (index < 0 || to < 0 || to >= current.candidates.length) return current;
      const candidates = [...current.candidates];
      const [item] = candidates.splice(index, 1);
      candidates.splice(to, 0, item!);
      return { ...current, candidates };
    });
    const patchCandidate = (key: string, patch: (candidate: ModelGroupCandidate) => ModelGroupCandidate | null) => updateRoute(route.id, (current) => ({
      ...current,
      candidates: current.candidates.flatMap((item) => {
        if (modelGroupCandidateKey(item) !== key) return [item];
        const next = patch(item);
        return next ? [next] : [];
      }),
    }));
    const commitCandidateSelection = async (key: string | undefined, selected: ModelGroupCandidate) => {
      const selectedKey = modelGroupCandidateKey(selected);
      const outcome: { value: 'applied' | 'duplicate' | 'full' | 'unavailable' } = { value: 'unavailable' };
      const ok = await save((latest) => {
        const index = latest.routes.findIndex((item) => item.id === route.id);
        const current = latest.routes[index];
        if (!current) return latest;
        const previous = key === undefined ? undefined
          : current.candidates.find((candidate) => modelGroupCandidateKey(candidate) === key);
        if (key !== undefined && !previous) return latest;
        if (key === selectedKey) {
          outcome.value = 'applied';
          return latest;
        }
        if (current.candidates.some((item) => modelGroupCandidateKey(item) === selectedKey)) {
          outcome.value = 'duplicate';
          return latest;
        }
        if (key === undefined && current.candidates.length >= MODEL_GROUP_LIMITS.candidates) {
          outcome.value = 'full';
          return latest;
        }
        const candidates = previous
          ? current.candidates.map((item) => {
              if (item !== previous) return item;
              const ownerOf = (candidate: ModelGroupCandidate) =>
                (!candidate.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(candidate.providerId) : null) ?? candidate.providerId;
              const sameTierOwner = selected.merged || item.merged
                ? !!selected.merged && !!item.merged && selected.merged.id === item.merged.id
                : ownerOf(selected) === ownerOf(item)
                  && (selected.agentDeviceId ?? undefined) === (item.agentDeviceId ?? undefined)
                  && (selected.accountId ?? undefined) === (item.accountId ?? undefined);
              return {
                ...selected,
                ...(item.off ? { off: item.off } : {}),
                ...(item.weight !== undefined ? { weight: item.weight } : {}),
                ...(item.tier && sameTierOwner ? { tier: item.tier } : {}),
                ...(item.effort ? { effort: item.effort } : {}),
              };
            })
          : [...current.candidates, selected];
        outcome.value = 'applied';
        return { ...latest, routes: latest.routes.map((item, i) => (i === index ? { ...item, candidates } : item)) };
      });
      if (ok && outcome.value === 'duplicate') toast.error(t('modelGroups.settings.duplicateSource'));
      return ok && outcome.value === 'applied';
    };
    const selectCandidate = (key?: string): NonNullable<ModelSelectorProps['onUnifiedSelect']> =>
      ({ engine, providerId, modelId, agentDevice }) =>
        commitCandidateSelection(key, {
          agentKind: engine,
          providerId,
          model: modelId,
          ...(agentDevice ? { agentDeviceId: agentDevice.deviceId } : {}),
        });
    const selectPlugin = (key?: string) => (selection: PluginEngineSelection) =>
      commitCandidateSelection(key, {
        agentKind: 'acp',
        providerId: selection.providerId,
        model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        ...(selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
      });
    const selectMerged = (key?: string) => (selection: ModelGroupSelection) => {
      const child = config.routes.find((item) => item.id === selection.id && !!item.parent);
      const member = child?.candidates.find((item) => !item.off) ?? child?.candidates[0];
      if (!child?.parent || !member) return false;
      return commitCandidateSelection(key, {
        agentKind: member.agentKind,
        providerId: member.providerId,
        model: member.model,
        ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
        merged: { id: child.parent.id, model: child.parent.model ?? child.id },
      });
    };
    const removeRoute = async () => {
      if (!await confirm({
        title: t('modelGroups.settings.deleteRouteConfirmTitle', { name: route.name }),
        description: t('modelGroups.settings.deleteRouteConfirmDescription'),
        confirmText: t('modelGroups.settings.delete'),
        cancelText: t('modelGroups.settings.cancel'),
        confirmVariant: 'destructive',
      })) return;
      if (await save((latest) => ({ ...latest, routes: latest.routes.filter((item) => item.id !== route.id) }))) back();
    };
    const full = route.candidates.length >= MODEL_GROUP_LIMITS.candidates;
    const hasSources = route.candidates.length > 0;
    detail = (
      <SettingsPageScope>
        <section className="flex min-w-0 flex-col" data-testid="model-group-route-detail">
          <SettingsPageHeader
            title={
              <EditableRouteTitle
                key={route.id}
                value={route.name}
                label={t('modelGroups.settings.name')}
                hint={t('modelGroups.settings.nameHint')}
                onCommit={(name) => updateRoute(route.id, (current) => ({ ...current, name }))}
              />
            }
            action={hasSources ? (
              <RouteTypeSelect
                value="model"
                disabled={switchingKind}
                onSelect={(next, fromKeyboard) => { if (next === 'provider') void switchRouteKind(route.id, 'model', 'provider', fromKeyboard); }}
              />
            ) : undefined}
            onBack={back}
            backLabel={t('modelGroups.settings.back')}
            backProps={{ 'data-settings-search-action': 'Return from a route to the model groups list' }}
          />
          <div className="mt-6 flex min-w-0 flex-col gap-9">
            {!hasSources && (
              <RouteTypeSection
                value="model"
                disabled={switchingKind}
                focusSelected={view.kind === 'route' && view.focusType}
                onSelect={(next, fromKeyboard) => { if (next === 'provider') void switchRouteKind(route.id, 'model', 'provider', fromKeyboard); }}
              />
            )}
            <SettingsSection>
              <SettingsCard>
                <RouteNoteRow
                  key={`note:${route.id}`}
                  value={route.note ?? ''}
                  label={t('modelGroups.settings.note')}
                  hint={t('modelGroups.settings.noteHint')}
                  placeholder={t('modelGroups.settings.notePlaceholder')}
                  onCommit={(note) => updateRoute(route.id, (current) => {
                    const { note: _previous, ...rest } = current;
                    void _previous;
                    return note ? { ...rest, note } : rest;
                  })}
                />
                <SettingsRow
                  title={t('modelGroups.settings.pick')}
                  hint={t(route.strategy === 'expiring' ? 'modelGroups.settings.tierHint' : `modelGroups.strategy.${route.strategy}.hint`)}
                  wrap
                  trailing={
                    <Select
                      data-setting-id={modelGroupsSettings.routes.id}
                      label={t('modelGroups.settings.pick')}
                      value={route.strategy}
                      groups={strategyGroups}
                      width="sm"
                      onValueChange={(value) => void updateRoute(route.id, (current) => ({ ...current, strategy: value as ModelGroupStrategy }))}
                    />
                  }
                />
                <SettingsRow
                  title={t('modelGroups.settings.effort')}
                  hint={t('modelGroups.settings.effortHint')}
                  wrap
                  trailing={
                    <Select
                      data-setting-id={modelGroupsSettings.routes.id}
                      label={t('modelGroups.settings.effort')}
                      value={modelGroupRouteEffort(route) ?? DEFAULT_MODEL_GROUP_EFFORT}
                      options={effortOptions}
                      width="sm"
                      onValueChange={(value) => void updateRoute(route.id, (current) => ({ ...current, effort: value }))}
                    />
                  }
                />
                <SettingsRow
                  title={t('modelGroups.settings.autoSwitch.title')}
                  hint={t('modelGroups.settings.autoSwitch.hint')}
                  wrap
                  trailing={
                    <Switch
                      data-setting-id={modelGroupsSettings.routes.id}
                      data-model-group-auto-switch
                      checked={modelGroupAutoSwitchOn(route)}
                      aria-label={t('modelGroups.settings.autoSwitch.title')}
                      onCheckedChange={(on) => void updateRoute(route.id, (current) => {
                        const { autoSwitch: _was, ...rest } = current;
                        void _was;
                        return on ? rest : { ...rest, autoSwitch: false };
                      })}
                    />
                  }
                />
                <ReservePercentRow
                  key={route.id}
                  value={route.reservePercent}
                  onChange={(next) => updateRoute(route.id, (current) => {
                    const { reservePercent: _was, ...rest } = current;
                    void _was;
                    return next !== undefined ? { ...rest, reservePercent: next } : rest;
                  })}
                />
              </SettingsCard>
            </SettingsSection>

            <SettingsSection
              title={t('modelGroups.settings.sources')}
              wrapHeader={modelGroupUsesAlignment(route.strategy)}
              action={<ModelGroupAlignment taskRouteIndex={taskRouteIndex} routeId={route.id} strategy={route.strategy} revision={route}
                sourceLabels={alignmentLabels}
                sourceDisplay={new Map(route.candidates.map(candidate => {
                  const key = modelGroupCandidateRowKey(candidate);
                  const deviceName = candidate.agentDeviceId ? taskRouteIndex?.deviceNames?.get(candidate.agentDeviceId) : undefined;
                  return [key, alignmentSourceDisplay(alignmentLabels.get(key) ?? candidate.providerId, deviceName)];
                }))} />}
              description={route.strategy === 'weighted'
                ? t('modelGroups.settings.weightHint')
                : route.strategy === 'expiring'
                  ? t('modelGroups.settings.sourceTierHint')
                  : undefined}
            >
              <SettingsCard>
                <SortableSettingsRows<ModelGroupCandidate>
                  items={route.candidates}
                  getId={modelGroupCandidateKey}
                  nameOf={candidateLabel}
                  onReorder={(keys) => updateRoute(route.id, (current) => ({ ...current, candidates: orderByKeys(current.candidates, modelGroupCandidateKey, keys) }))}
                  onMove={move}
                  renderRow={(candidate, index, handle) => {
                  const names = namesOf(candidate);
                  const harness = names.harnessName ?? modelGroupHarnessLabel(candidate.agentKind);
                  const label = candidateLabel(candidate);
                  const key = modelGroupCandidateKey(candidate);
                  const merged = mergedOf(candidate);
                  const displayMember = merged?.child?.candidates.find((item) => !item.off)
                    ?? merged?.child?.candidates[0]
                    ?? candidate;
                  const displayNames = displayMember === candidate ? names : namesOf(displayMember);
                  const mergedBalance = merged?.owner
                    ? mergedBalances.get(referenceBalanceKey(candidate)) ?? mergedBalances.get(routeBalanceKey(merged.owner.id))
                    : undefined;
                  const covered = coveredBy(candidate);
                  const tier = candidate.tier ?? DEFAULT_MODEL_GROUP_TIER;
                  const reason = !candidate.off && availability.candidate(route, candidate);
                  const quota = !merged ? sourceQuotaForDisplay(sourceQuotaStatus(sourceOptions, candidate, candidate.model), reason, t) : null;
                  const poolUsesCredits = !merged && sourceUsesPoolCredits(sourceOptions, candidate);
                  const hintReason = !merged || enabledMergedMembers.get(route.id)?.has(key) ? reason : undefined;
                  return (
                    <SettingsRow
                      media
                      wrap
                      data-model-group-candidate={index}
                      data-model-group-candidate-merged={merged ? '' : undefined}
                      lead={
                        <span className="flex items-center gap-3">
                          <span className="flex items-center gap-1">
                            {handle}
                            <span className="w-5 text-center text-12 tabular-nums leading-[1.33] text-[var(--text-tertiary)]">{index + 1}</span>
                          </span>
                          <SettingsRowIcon>
                            {displayMember.agentKind === 'acp' && !displayNames.provider ? (
                              <PluginEngineIcon iconDataUrl={displayNames.pluginEngine?.iconDataUrl} size={16} />
                            ) : (
                              <ProviderMark providerId={displayNames.provider?.id ?? displayMember.providerId} name={displayNames.provider?.name} routing={displayNames.provider?.routing} logoKind={displayNames.provider?.logoKind} customIcon={displayNames.provider?.customIcon}
                                colorClass="text-[var(--text-primary)]" withMargin={false} />
                            )}
                          </SettingsRowIcon>
                        </span>
                      }
                      title={<CandidateSourceEditor
                        merged={merged}
                        displayMember={displayMember}
                        displayNames={displayNames}
                        devices={routeDevices.devices}
                        home={pickerHome}
                        mergedPickerConfig={mergedPickerConfig}
                        pickerPluginEngines={pickerPluginEngines}
                        onSelectBuiltIn={selectCandidate(key)}
                        onSelectPlugin={selectPlugin(key)}
                        onSelectMerged={selectMerged(key)}
                      />}
                      tag={merged ? (!merged.owner || !merged.child) && t('modelGroups.settings.mergedUnavailable')
                        : !reason && covered && t('modelGroups.settings.coveredByMerged', { name: covered })}
                      hint={sourceRowHint(merged ? (
                        <>
                          {merged.owner ? (
                            <RowDetailLink name={merged.name} label={t('modelGroups.overview.openRoute', { name: merged.name })}
                              marker={{ 'data-model-group-merged-link': merged.owner.id }}
                              onOpen={() => setView({ kind: 'source', id: merged.owner!.id })} />
                          ) : merged.name}
                          {` · ${t('modelGroups.settings.routeTypeProvider')}`}
                          {merged.owner ? ` · ${t('modelGroups.sourceCount', { count: (merged.child ? merged.child.candidates : merged.owner.sources).filter((item) => !item.off).length })}` : null}
                        </>
                      ) : <>
                        {sourceRowHint(<><ProviderLink source={names.provider ? { ...candidate, providerId: names.provider.id } : candidate} name={names.sourceLabel} />{harness ? ` · ${harness}` : null}</>, hintReason)}
                        {quota && <> · <SourceCreditsControl status={{ ...quota, usingCredits: quota.usingCredits && !reason && !candidate.off }} checked={candidate.allowCredits === true}
                          onChange={(checked) => void patchCandidate(key, (item) => ({
                            ...item, allowCredits: checked ? true : undefined,
                          }))} /></>}
                        {poolUsesCredits && <SourcePoolCreditsNote />}
                      </>, merged ? hintReason : undefined)}
                      className={sourceRowClassName(candidate.off, !!reason || quota?.blocked === true)}
                      trailing={
                        <span className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
                          {mergedBalance && mergedBalance.left != null && (
                            <span className="flex items-center" data-model-group-candidate-balance><MixedBalanceSummary balance={mergedBalance} /></span>
                          )}
                          {route.strategy === 'expiring' && (
                            <span className="flex items-center" data-model-group-candidate-tier={tier}>
                              <TierSelect
                                value={tier}
                                label={t('modelGroups.settings.tierAria', { name: label })}
                                onChange={(next) => void patchCandidate(key, (item) => ({ ...item, tier: next }))}
                              />
                            </span>
                          )}
                          <span className="flex items-center" data-model-group-candidate-effort={candidate.effort ?? ''}>
                            <Select
                              data-setting-id={modelGroupsSettings.routes.id}
                              label={`${t('modelGroups.settings.sourceEffort')} · ${label}`}
                              value={candidate.effort ?? FOLLOW_ROUTE_EFFORT}
                              options={sourceEffortOptions}
                              width="xs"
                              onValueChange={(value) => void patchCandidate(key, (item) => {
                                const { effort: _previous, ...rest } = item;
                                void _previous;
                                return value === FOLLOW_ROUTE_EFFORT ? rest : { ...rest, effort: value };
                              })}
                            />
                          </span>
                          {route.strategy === 'weighted' && (
                            <span className="flex items-center">
                              <WeightInput
                                key={`${key}:${modelGroupWeight(candidate.weight)}`}
                                value={modelGroupWeight(candidate.weight)}
                                label={t('modelGroups.settings.weightAria', { name: label })}
                                onCommit={(weight) => patchCandidate(key, (item) => {
                                  const { weight: _weight, ...rest } = item;
                                  void _weight;
                                  return weight === 1 ? rest : { ...rest, weight };
                                })}
                              />
                            </span>
                          )}
                          <span className="flex shrink-0 items-center gap-1">
                            <RowIconButton label={t('modelGroups.settings.remove')}
                              onClick={() => void patchCandidate(key, () => null)}><X size={15} /></RowIconButton>
                            <Tip text={!merged || merged.owner ? alignmentHint : null}>
                              <span className="inline-flex">
                                <Switch
                                  data-setting-id={modelGroupsSettings.routes.id}
                                  checked={!candidate.off}
                                  aria-label={t('modelGroups.settings.useSource', { name: label })}
                                  onCheckedChange={(on) => void patchCandidate(key, (item) => {
                                    const { off: _off, ...rest } = item;
                                    void _off;
                                    return on ? rest : { ...rest, off: true };
                                  })}
                                />
                              </span>
                            </Tip>
                          </span>
                        </span>
                      }
                    />
                  );
                  }}
                />
                {route.candidates.length === 0 && (
                  <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.settings.sourcesEmpty')}</SettingsBlock>
                )}
                <SettingsRow
                  title={t('modelGroups.settings.addSource')}
                  hint={full ? t('modelGroups.settings.sourcesFull', { count: MODEL_GROUP_LIMITS.candidates }) : undefined}
                  wrap
                  trailing={
                    <div className="w-[280px] max-w-full">
                      <ModelSelector
                        purpose="route-source"
                        data-setting-id={modelGroupsSettings.routes.id}
                        remoteAgent={(routeDevices.devices || pickerHome) ? { devices: routeDevices.devices ?? [], selectedDeviceId: null, ...pickerHome } : undefined}
                        pluginEngines={
                          pickerPluginEngines.hasSources
                            ? {
                                engines: pickerPluginEngines.engines,
                                active: null,
                                readCatalogue: pickerPluginEngines.readCatalogue,
                                onSelect: selectPlugin(),
                              }
                            : undefined
                        }
                        modelGroups={{ config: mergedPickerConfig, active: null, onSelect: () => undefined, onPickMerged: selectMerged(), listMembers: true }}
                        disabled={full}
                        modelId=""
                        effort=""
                        onModelChange={() => false}
                        onEffortChange={() => undefined}
                        configurationEnabled="harness"
                        unifiedSelectionPolicy="official"
                        triggerVariant="field"
                        popoverSide="bottom"
                        ariaContext={t('modelGroups.settings.addSource')}
                        placeholder={t('modelGroups.settings.chooseModel')}
                        onUnifiedSelect={selectCandidate()}
                      />
                    </div>
                  }
                />
              </SettingsCard>
            </SettingsSection>

            <ModelGroupRouteExceptions
              key={route.id}
              route={route}
              routes={userRoutes}
              onChange={(next) => updateRoute(route.id, (current) => ({ ...current, exceptions: next }))}
            />

            <ModelGroupRoutePreview key={`try:${route.id}`} resetKey={JSON.stringify(route)} routes={[route]} nameCandidates={allCandidates} />

            <SettingsSection>
              <SettingsCard>
                <SettingsRow danger title={t('modelGroups.settings.deleteRoute')} onClick={() => void removeRoute()}
                  data-settings-search-action="Deletes this route after confirmation" />
              </SettingsCard>
            </SettingsSection>
          </div>
        </section>
      </SettingsPageScope>
    );
  }

  const list = (
    <SettingsSection variant="page" title={t('modelGroups.title')} description={t('modelGroups.description')} testId="model-groups-settings">
      {loaded && (
        <ModelGroupsOverview config={config} data={overview} availability={availability}
          onOpenRoute={(id) => { if (userRoutes.some((item) => item.id === id)) openRoute(id); }}
          onOpenSourceRoute={(id) => { captureScroll(); setView({ kind: 'source', id }); }} />
      )}
      <SettingsSection
        title={t('modelGroups.routes')}
        titleId={modelGroupsSettings.routes.targetId}
        description={t('modelGroups.routesDescription')}
        caption={t('modelGroups.settings.scopeNote')}
        action={!privacy && (
          <Button variant="secondary" size="md" onClick={() => void addRoute()} disabled={!loaded || userRoutes.length >= MODEL_GROUP_LIMITS.routes}
            data-settings-search-action="Creates a route and opens it">
            <Plus size={14} aria-hidden />
            {t('modelGroups.settings.newRoute')}
          </Button>
        )}
      >
        <div className="flex flex-col gap-4">
          {userRoutes.length > 0 && (
            <div role="group" aria-label={t('modelGroups.kinds.byModel')} data-model-group-kind="model" className="flex flex-col gap-1.5">
              {sourceRoutes.length > 0 && <div className={ROUTE_KIND_LABEL}>{t('modelGroups.kinds.byModel')}</div>}
              <SettingsCard>
                {userRoutes.map((item) => (
                  <SettingsRow
                    key={item.id}
                    media
                    data-model-group-route={item.id}
                    data-settings-search-action="Opens one route"
                    lead={<SettingsRowIcon><Sparkles size={16} aria-hidden /></SettingsRowIcon>}
                    title={privacy?.route(item.id) ?? item.name}
                    hint={routeSummary(item)}
                    chevron
                    onClick={() => openRoute(item.id)}
                  />
                ))}
              </SettingsCard>
            </div>
          )}
          {sourceRoutes.length > 0 && (
            <div role="group" aria-label={t('modelGroups.kinds.byProvider')} data-model-group-kind="provider" className="flex flex-col gap-1.5">
              {userRoutes.length > 0 && <div className={ROUTE_KIND_LABEL}>{t('modelGroups.kinds.byProvider')}</div>}
              <SettingsCard>
                {sourceRoutes.map((item) => (
                  <SourceRouteRow key={item.id} route={item} config={config} options={sourceOptions} onOpen={() => { captureScroll(); setView({ kind: 'source', id: item.id }); }} />
                ))}
                <ProviderAllocationRows config={config} />
              </SettingsCard>
            </div>
          )}
          {!loaded && loadFailed ? (
            <ErrorNotice
              role="alert"
              message={t('bots.remoteSettings.loadFailed')}
              actions={
                <Button size="sm" compact type="button" data-settings-search-action="Retry loading the model groups list after a failed read" onClick={retry}>
                  <RefreshCw size={12} />
                  {t('commonUi.retry')}
                </Button>
              }
            />
          ) : !loaded ? (
            <SettingsCard>
              <SettingsBlock
                role="status"
                className="flex items-center justify-center gap-2 py-8 text-13 text-[var(--text-secondary)]"
              >
                <Spinner size={14} />
                <span>{t('ccAgent.common.loading')}</span>
              </SettingsBlock>
            </SettingsCard>
          ) : sourceRoutes.length === 0 && (
            <SettingsCard className="empty:hidden">
              <ProviderAllocationRows config={config} />
              {userRoutes.length === 0 && (
                <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.settings.routesEmpty')}</SettingsBlock>
              )}
            </SettingsCard>
          )}
        </div>
      </SettingsSection>
      {!privacy && !target && <ModelSettingsElsewhere onOpenBuddyDevice={(deviceId) => { captureScroll(); setView({ kind: 'buddies', id: deviceId }); }} />}
    </SettingsSection>
  );
  return (
    <RoutingPrivacy.Provider value={privacy}>
      {detail}
      <Activity mode={detail ? 'hidden' : 'visible'}>{list}</Activity>
    </RoutingPrivacy.Provider>
  );
}
