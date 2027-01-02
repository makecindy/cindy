import { confirmSessionRoute } from './confirmSessionRoute';
import type { ModelGroupDeferredChoice } from '../../../shared/modelGroups';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';

import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import type { PluginModelRouteNote } from '@/lib/ccAgent.types';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import { deviceDisplayName } from '@/lib/deviceName';
import { extractIpcError } from '@/utils/ipcError';
import { createLogger } from '@/lib/logger';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import {
  buildModelGroupRouteNote,
  modelGroupSourceLabel,
  type ModelGroupLocationName,
} from '../../../shared/modelGroupRouteNoteText';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import {
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginProviderModel,
} from '../../../shared/pluginEngines';

import {
  MODEL_GROUPS_DEFAULTS,
  type ModelGroupAppliedException,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupRouteNote,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupsConfig,
  type ModelGroupSourceRouteEdit,
  type ModelGroupSourceRowEdit,
  SOURCE_ROUTE_METADATA_FIELDS,
  type ModelGroupSourceRoute,
  type ModelGroupSwitchOffer,
  type ModelGroupTraceEntry,
} from '../../../shared/modelGroups';
import { getDeviceModelGroupSwitchOffer, type ModelGroupStageOutcome } from './remoteModelGroups';
import {
  useModelGroupsTarget,
  useRouteDevicesProviders,
  useRouteProviders,
  useRouteReceivedShares,
  type ModelGroupsView,
} from './modelGroupsTarget';

const log = createLogger('model-groups');

let cached: {
  owner: string | null;
  generation: number;
  config: ModelGroupsConfig;
  visible: ModelGroupsConfig;
} | null = null;
let loading: {
  owner: string | null;
  generation: number;
  watchEpoch: number;
  promise: Promise<void | 'failed'>;
  explicitDirty: boolean;
  pushDirty: boolean;
} | null = null;
let saving: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();
let activeWatchers = 0;
let watchEpoch = 0;
let detachSharedWatch: (() => void) | null = null;

const isCachedCurrent = (): boolean =>
  !!cached && isDataOwnerGenerationCurrent({ dataOwnerId: cached.owner, generation: cached.generation });
const currentConfig = (): ModelGroupsConfig => (isCachedCurrent() ? cached!.config : MODEL_GROUPS_DEFAULTS);
const currentVisible = (): ModelGroupsConfig => (isCachedCurrent() ? cached!.visible : MODEL_GROUPS_DEFAULTS);

function publish(owner: string | null, generation: number, next: ModelGroupsConfig): void {
  if (!isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation })) return;
  const hidden = next.routes.some((route) => route.hidden);
  cached = {
    owner,
    generation,
    config: next,
    visible: hidden ? { ...next, routes: next.routes.filter((route) => !route.hidden) } : next,
  };
  for (const listener of listeners) listener();
}

function runModelGroupsRefresh(reason: 'join' | 'explicit' | 'push'): Promise<void | 'failed'> {
  const { dataOwnerId: owner, generation } = getDataOwnerGeneration();
  const isCurrent = () => isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation });
  if (loading && loading.owner === owner && loading.generation === generation) {
    if (reason === 'explicit') {
      loading.explicitDirty = true;
    } else if (reason === 'push') {
      loading.pushDirty = true;
    } else if (loading.watchEpoch !== watchEpoch) {
      loading.explicitDirty = true;
      loading.watchEpoch = watchEpoch;
    }
    return loading.promise;
  }
  const state: NonNullable<typeof loading> = {
    owner,
    generation,
    watchEpoch,
    promise: Promise.resolve(),
    explicitDirty: false,
    pushDirty: false,
  };
  const promise = (async (): Promise<void | 'failed'> => {
    try {
      while (true) {
        let result: 'failed' | undefined;
        try {
          const pendingSave = saving;
          await pendingSave;
          if (!isCurrent()) return;
          state.explicitDirty = false;
          state.pushDirty = false;
          const next = await window.electronAPI.modelGroups.get();
          if (!isCurrent()) return;
          if (pendingSave === saving) {
            publish(owner, generation, next);
          } else {
            const reload = saving.then(async () => {
              if (!isCurrent()) return;
              state.explicitDirty = false;
              state.pushDirty = false;
              const latest = await window.electronAPI.modelGroups.get();
              publish(owner, generation, latest);
            });
            saving = reload.catch(() => undefined);
            await reload;
          }
        } catch (err: unknown) {
          log.warn('model groups unavailable', err);
          result = 'failed';
        }
        const shouldRepeat = isCurrent() && (state.explicitDirty || (state.pushDirty && activeWatchers > 0));
        if (!shouldRepeat) return result;
      }
    } finally {
      if (loading === state) loading = null;
    }
  })();
  state.promise = promise;
  loading = state;
  return promise;
}

export function refreshModelGroups(): Promise<void | 'failed'> {
  return runModelGroupsRefresh('explicit');
}

function retainModelGroupsSubscription(): () => void {
  activeWatchers += 1;
  if (activeWatchers === 1) {
    watchEpoch += 1;
    const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as typeof window.electronAPI | undefined;
    const maker = api?.maker;
    const notifyPush = () => {
      if (activeWatchers > 0) void runModelGroupsRefresh('push');
    };
    const offProviders = maker?.onProvidersChanged?.(notifyPush);
    const offEngines = maker?.onPluginEnginesChanged?.(notifyPush);
    const offAccounts = api?.subscriptionAccounts?.onChanged?.((event) => {
      const payload = event as { providerId?: unknown; change?: unknown } | undefined;
      if (!payload?.change && typeof payload?.providerId === 'string' && pluginEngineKeyFromProviderId(payload.providerId)) {
        notifyPush();
      }
    });
    let hiddenShareReadOwed = false;
    const offShares = api?.providerShare?.onReceivedChanged?.(() => {
      if (isWindowShown()) notifyPush();
      else hiddenShareReadOwed = true;
    });
    const offShown = subscribeWindowShown((shown) => {
      if (!shown || !hiddenShareReadOwed) return;
      hiddenShareReadOwed = false;
      notifyPush();
    });
    const offShareCatalog = api?.deviceLink?.onRemotePush?.((push) => {
      if (push.channel === 'maker:provider:changed' && push.deviceId.startsWith('share:')) {
        notifyPush();
      }
    });
    detachSharedWatch = () => {
      if (typeof offProviders === 'function') offProviders();
      if (typeof offEngines === 'function') offEngines();
      if (typeof offAccounts === 'function') offAccounts();
      if (typeof offShares === 'function') offShares();
      offShown();
      if (typeof offShareCatalog === 'function') offShareCatalog();
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWatchers = Math.max(0, activeWatchers - 1);
    if (activeWatchers === 0) {
      const detach = detachSharedWatch;
      detachSharedWatch = null;
      detach?.();
    }
  };
}

export function sourceRouteEdits(previous: ModelGroupsConfig, next: ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit): ModelGroupSourceRouteEdit[] {
  if (!next.sourceRoutes || next.sourceRoutes === previous.sourceRoutes) return [];
  const before = new Map((previous.sourceRoutes ?? []).filter(route => !route.auto).map(route => [route.id, route]));
  const edits: ModelGroupSourceRouteEdit[] = [];
  for (const route of next.sourceRoutes) {
    if (route.auto) continue;
    const original = before.get(route.id);
    before.delete(route.id);
    if (route !== original) edits.push(rowEdit?.id === route.id ? rowEdit : {
      id: route.id,
      change: route.sources === original?.sources ? 'metadata' : 'members',
      ...(original ? { metadataFields: SOURCE_ROUTE_METADATA_FIELDS.filter(key => route[key] !== original[key]) } : {}),
    });
  }
  for (const id of before.keys()) edits.push({ id, change: 'remove' });
  return edits;
}

export function saveModelGroups(change: (latest: ModelGroupsConfig) => ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit): Promise<ModelGroupsConfig> {
  const { dataOwnerId: owner, generation } = getDataOwnerGeneration();
  const run = saving.then(async () => {
    if (
      !isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation })
      || !cached
      || cached.owner !== owner
      || cached.generation !== generation
    ) {
      throw new Error('model groups are not loaded for this account');
    }
    const previous = cached.config;
    const next = change(previous);
    if (next === previous) return previous;
    const saved = await window.electronAPI.modelGroups.set({
      ...next, localRevision: previous.localRevision, sourceRouteEdits: sourceRouteEdits(previous, next, rowEdit),
    }).catch(async error => {
      if (extractIpcError(error)?.code === 'REVISION_CONFLICT' && isDataOwnerGenerationCurrent({ dataOwnerId: owner, generation })) {
        publish(owner, generation, await window.electronAPI.modelGroups.get());
      }
      throw error;
    });
    publish(owner, generation, saved);
    return saved;
  });
  saving = run.catch(() => undefined);
  return run;
}

export function accountsRouteOf(config: ModelGroupsConfig, providerId: string): ModelGroupSourceRoute | null {
  return (config.sourceRoutes ?? []).find((route) => !route.hidden && route.sources.some((source) =>
    !source.off && !source.agentDeviceId && !!source.accountId && source.providerId === providerId)) ?? null;
}

export function hasSmartRoutes(config: ModelGroupsConfig): boolean {
  return config.routes.some((route) => !route.parent) || (config.sourceRoutes ?? []).some((route) => !route.hidden);
}

export function hasCachedSmartRoutes(): boolean {
  return isCachedCurrent() && hasSmartRoutes(cached!.visible);
}

export function useAccountsRoute(providerId: string | null | undefined): ModelGroupSourceRoute | null {
  const { config } = useModelGroups(!!providerId);
  return useMemo(() => (providerId ? accountsRouteOf(config, providerId) : null), [config, providerId]);
}

function subscribeModelGroups(listener: () => void): () => void {
  listeners.add(listener);
  const offOwner = subscribeDataOwnerGeneration(listener);
  return () => {
    listeners.delete(listener);
    offOwner();
  };
}

const subscribeNoModelGroups = () => () => undefined;

export function useModelGroups(enabled = true, options: { includeHidden?: boolean } = {}): ModelGroupsView {
  return (useModelGroupsTarget()?.useConfig ?? useLocalModelGroups)(enabled, options);
}

function useLocalModelGroups(enabled: boolean, options: { includeHidden?: boolean }): ModelGroupsView {
  const ownerState = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const config = useSyncExternalStore(
    enabled ? subscribeModelGroups : subscribeNoModelGroups,
    options.includeHidden ? currentConfig : currentVisible,
    () => MODEL_GROUPS_DEFAULTS,
  );
  const [failedReadOwner, setFailedReadOwner] = useState<typeof ownerState | null>(null);
  useEffect(() => {
    if (!enabled) {
      setFailedReadOwner(null);
      return undefined;
    }
    const release = retainModelGroupsSubscription();
    let active = true;
    void runModelGroupsRefresh('join').then((result) => {
      if (active && result === 'failed' && isDataOwnerGenerationCurrent(ownerState) && !isCachedCurrent()) {
        setFailedReadOwner(ownerState);
      }
    });
    return () => {
      active = false;
      release();
    };
  }, [enabled, ownerState]);
  const loaded = !!cached && cached.owner === ownerState.dataOwnerId && cached.generation === ownerState.generation;
  return {
    config: enabled ? config : MODEL_GROUPS_DEFAULTS,
    loaded,
    loadFailed: enabled && !loaded && failedReadOwner === ownerState,
  };
}

export async function resolveModelGroup(
  selection: ModelGroupSelection,
  context?: ModelGroupResolveRequest['context'],
  location?: ModelGroupResolveRequest['location'],
  options?: { sshHostId?: string; existingSession?: true; throwOnError?: true },
): Promise<ModelGroupResolveResult | null> {
  try {
    return await window.electronAPI.modelGroups.resolve({
      selection,
      ...(context ? { context } : {}),
      ...(options?.existingSession ? { existingSession: true as const } : {}),
      ...(location ? { location } : {}),
      ...(options?.sshHostId ? { sshHostId: options.sshHostId } : {}),
    });
  } catch (err) {
    log.warn('model group resolve failed', err);
    if (options?.throwOnError) throw err;
    return null;
  }
}

export async function previewModelGroup(
  selection: ModelGroupSelection,
  context?: ModelGroupResolveRequest['context'],
  location?: ModelGroupResolveRequest['location'],
): Promise<ModelGroupResolveResult | null> {
  try {
    return await window.electronAPI.modelGroups.resolve({
      selection,
      ...(context ? { context } : {}),
      ...(location ? { location } : {}),
      dryRun: true,
    });
  } catch (err) {
    log.warn('model group preview failed', err);
    return null;
  }
}

export function commitModelGroupDecision(result: ModelGroupResolveResult | null): void {
  if (result?.decisionId) void window.electronAPI.modelGroups.commit(result.decisionId)
    .catch((err: unknown) => log.warn('model group decision commit failed', err));
}

export async function bindModelGroupSession(
  sessionId: string,
  selection: ModelGroupSelection,
  result: ModelGroupResolveResult | Pick<ModelGroupSwitchOffer, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'> | null,
  options: { taskEffort?: boolean; taskEffortLevel?: string } = {},
): Promise<boolean> {
  try {
    const confirmed = await confirmSessionRoute(
      sessionId, selection, result, options,
      request => window.electronAPI.modelGroups.bindSession(request),
    );
    if (confirmed && result && 'outcome' in result) commitModelGroupDecision(result);
    return confirmed;
  } catch (err) {
    log.warn('model group session binding failed', err);
    return false;
  }
}

export async function stageSessionModelGroup(
  sessionId: string,
  selection: ModelGroupSelection,
  deferSelection: ModelGroupDeferredChoice,
): Promise<ModelGroupStageOutcome> {
  try {
    const response = await window.electronAPI.modelGroups.bindSession({
      sessionId, selection, deferSelection,
    });
    return response?.deferred === true ? { staged: true } : { staged: false };
  } catch (error) {
    log.warn('model group session stage failed', { sessionId, error });
    return { staged: false, error };
  }
}

export async function unbindModelGroupSession(sessionId: string): Promise<boolean> {
  try {
    const api = window.electronAPI?.modelGroups;
    if (!api?.unbindSession) return false;
    const result = await api.unbindSession({ sessionId });
    return result?.unbound === true;
  } catch (err) {
    log.warn('model group session unbind failed', err);
    return false;
  }
}

export async function getModelGroupSessionBinding(sessionId: string): Promise<ModelGroupSessionBindingView | null> {
  try {
    const api = window.electronAPI?.modelGroups;
    if (!api?.getSessionBinding) return null;
    return await api.getSessionBinding({ sessionId });
  } catch (err) {
    log.warn('model group session binding read failed', err);
    return null;
  }
}

export interface ModelGroupLocationNameOptions {
  shareName?: (agentDeviceId: string) => string | null;
  isReceivedShare?: (agentDeviceId: string) => boolean;
  remoteLocations?: readonly { deviceId: string; name?: string | null }[];
}

export function routeSourceNameForSelf(taskDeviceId?: string | null) {
  return (device: DeviceLinkDeviceView) =>
    taskDeviceId && taskDeviceId !== device.deviceId ? selfDeviceName(device) : device.selfName || device.name;
}

export function deviceLinkNameSources(
  list: readonly DeviceLinkDeviceView[] | null | undefined,
  nameForSelf = routeSourceNameForSelf(),
): { deviceId: string; name: string }[] {
  if (!list) return [];
  return list
    .filter((device) => !isMobilePlatform(device.platform))
    .map((device) => ({
      deviceId: device.deviceId,
      name: device.isSelf ? nameForSelf(device) : device.name,
    }));
}

export function modelGroupLocationNameFrom(
  devices: readonly { deviceId: string; name?: string | null }[],
  shareNameOrOptions?: ((agentDeviceId: string) => string | null) | ModelGroupLocationNameOptions,
): (agentDeviceId: string, fallbackName?: string | null) => string {
  const options: ModelGroupLocationNameOptions = typeof shareNameOrOptions === 'function'
    ? { shareName: shareNameOrOptions }
    : (shareNameOrOptions ?? {});
  return (agentDeviceId, fallbackName) => {
    const received = options.isReceivedShare?.(agentDeviceId);
    if (received !== false) {
      const shared = options.shareName?.(agentDeviceId);
      if (shared) return shared;
    }
    const knownDevice = devices.find((device) => device.deviceId === agentDeviceId);
    const knownDeviceName = knownDevice?.name?.trim();
    if (knownDeviceName && knownDeviceName !== agentDeviceId) {
      return deviceDisplayName(agentDeviceId, knownDeviceName, devices);
    }
    const remote = options.remoteLocations?.find((device) => device.deviceId === agentDeviceId);
    const remoteName = remote?.name?.trim();
    if (remoteName && remoteName !== agentDeviceId) {
      return remoteName;
    }
    if (received === false) {
      const fallbackShare = options.shareName?.(agentDeviceId);
      if (fallbackShare) return fallbackShare;
    }
    return deviceDisplayName(agentDeviceId, fallbackName);
  };
}

export function useModelGroupLocationName(): ModelGroupLocationName {
  const deviceDirectory = useDeviceLinkDeviceList();
  const { devices: selectableDevices } = useSelectableDevices();
  const shares = useRouteReceivedShares();
  const { nameFor, isReceived } = useProviderShareAgentDevices(undefined, null, shares);
  const allDevices = useMemo(
    () => (deviceDirectory ? deviceLinkNameSources(deviceDirectory) : selectableDevices),
    [deviceDirectory, selectableDevices],
  );
  return useMemo(
    () => modelGroupLocationNameFrom(allDevices, { shareName: nameFor, isReceivedShare: isReceived }),
    [allDevices, nameFor, isReceived],
  );
}

type CandidateRef = Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;

export interface ModelGroupCandidateNames {
  provider: ProviderView | undefined;
  remoteCatalog?: { providers: readonly ProviderView[]; retained?: boolean };
  pluginEngine?: PluginEngineChoice;
  harnessName?: string;
  modelName: string;
  sourceName: string;
  sourceLabel: string;
  location?: string;
  known: boolean;
  connected: boolean;
}

export function useModelGroupCandidateNames(
  candidates: readonly CandidateRef[],
  { includeRemoteCatalog = false }: { includeRemoteCatalog?: boolean } = {},
): (candidate: CandidateRef, fallback?: { modelName?: string; sourceName?: string }) => ModelGroupCandidateNames {
  const { t } = useTranslation();
  const { providers } = useRouteProviders();
  const { received: receivedShares } = useRouteReceivedShares();
  const locationName = useModelGroupLocationName();
  const remoteKey = [...new Set(candidates.flatMap((candidate) => (candidate.agentKind !== 'acp' && candidate.agentDeviceId ? [candidate.agentDeviceId] : [])))].sort().join('\n');
  const remoteIds = useMemo(() => (remoteKey ? remoteKey.split('\n') : []), [remoteKey]);
  const catalogs = useRouteDevicesProviders(remoteIds, { retainDisplaySnapshot: includeRemoteCatalog });
  const hasAcp = candidates.some((candidate) => candidate.agentKind === 'acp');
  const acpRemoteKey = [...new Set(candidates.flatMap((candidate) => (candidate.agentKind === 'acp' && candidate.agentDeviceId ? [candidate.agentDeviceId] : [])))].sort().join('\n');
  const acpRemoteIds = useMemo(() => (acpRemoteKey ? acpRemoteKey.split('\n') : []), [acpRemoteKey]);
  const pluginEngines = usePickerPluginEngines({ enabled: hasAcp, rememberedDeviceIds: acpRemoteIds, hostDeviceId: useModelGroupsTarget()?.deviceId });
  return useCallback((candidate: CandidateRef, fallback?: { modelName?: string; sourceName?: string }) => {
    if (candidate.agentKind === 'acp') {
      const key = pluginEngineKeyFromProviderId(candidate.providerId);
      const hostProviderId = pluginEngineHostProviderIdFromProviderId(candidate.providerId);
      const exactEngine = pluginEngines.findEngine(candidate.providerId, candidate.agentDeviceId);
      const anyEngine = exactEngine
        ?? pluginEngines.engines.find((item) => item.providerId === candidate.providerId || (key !== null && item.key === key))
        ?? null;
      const hasAccountSourceName = !!candidate.accountId && !!fallback?.sourceName && fallback.sourceName !== candidate.providerId;
      if (hostProviderId) {
        const provider = !candidate.agentDeviceId
          ? providers.find((item) => item.id === hostProviderId)
          : undefined;
        const resolved = !candidate.agentDeviceId && exactEngine && provider
          ? resolveHostRoutedPluginProviderModel(exactEngine, provider, candidate.model)
          : null;
        const fallbackHostModel = resolved?.model ?? (provider
          ? (['codex', 'pi', 'claude-code'] as const)
            .map((agent) => provider.models[agent]?.find((item) => item.id === candidate.model))
            .find((item) => item !== undefined)
          : undefined);
        const sourceName = hasAccountSourceName
          ? fallback!.sourceName!
          : provider?.name
            ?? (fallback?.sourceName && fallback.sourceName !== candidate.providerId
              ? fallback.sourceName
              : hostProviderId);
        const modelName = fallbackHostModel?.name
          ?? (fallback?.modelName && fallback.modelName !== candidate.model ? fallback.modelName : candidate.model);
        const harnessName = exactEngine?.name ?? anyEngine?.name ?? t('newChat.pluginEngines.genericName');
        return {
          provider,
          pluginEngine: exactEngine ?? anyEngine ?? undefined,
          harnessName,
          modelName,
          sourceName,
          sourceLabel: modelGroupSourceLabel({ sourceName, agentDeviceId: candidate.agentDeviceId }, locationName, t),
          ...(candidate.agentDeviceId ? { location: locationName(candidate.agentDeviceId) } : {}),
          known: !candidate.agentDeviceId && !!exactEngine && !!provider,
          connected: !candidate.agentDeviceId
            && !!exactEngine
            && !exactEngine.suspended
            && exactEngine.availability.state !== 'unavailable'
            && !!resolved,
        };
      }
      const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
      const sharedLabel = shareId ? receivedShares.find((share) => share.shareId === shareId)?.providerLabel : undefined;
      const modelEntry = (exactEngine ?? anyEngine)?.models.find((item) => item.id === candidate.model);
      const sourceName = hasAccountSourceName
        ? fallback!.sourceName!
        : exactEngine?.name
          ?? (fallback?.sourceName && fallback.sourceName !== candidate.providerId
            ? fallback.sourceName
            : anyEngine?.name ?? sharedLabel ?? fallback?.sourceName ?? t('newChat.pluginEngines.genericName'));
      const modelName = candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL
        ? t('newChat.pluginEngines.defaultModel')
        : modelEntry?.displayName ?? (fallback?.modelName && fallback.modelName !== candidate.model ? fallback.modelName : candidate.model);
      const modelDisabled = !!exactEngine?.disabledModels?.some((item) => item.id === candidate.model);
      const modelAllowed = !!exactEngine && !modelDisabled
        && !(exactEngine.defaultModelAllowed === false && (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL || !modelEntry));
      return {
        provider: undefined,
        pluginEngine: exactEngine ?? anyEngine ?? undefined,
        modelName,
        sourceName,
        sourceLabel: modelGroupSourceLabel({ sourceName, agentDeviceId: candidate.agentDeviceId }, locationName, t),
        ...(candidate.agentDeviceId ? { location: locationName(candidate.agentDeviceId) } : {}),
        known: !!exactEngine,
        connected: !!exactEngine && !exactEngine.suspended && exactEngine.availability.state !== 'unavailable' && modelAllowed,
      };
    }
    const agent = candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind;
    const catalog = candidate.agentDeviceId ? catalogs.get(candidate.agentDeviceId) : undefined;
    const list = candidate.agentDeviceId ? remoteAgentProviders(catalog && !catalog.retained ? catalog.providers : []) : providers;
    const provider = list.find((item) => item.id === candidate.providerId);
    const model = provider?.models[agent]?.find((item) => item.id === candidate.model);
    const everywhere = [providers, ...[...catalogs.values()].map((item) => item.providers ?? [])];
    const knownModel = model ?? everywhere.flatMap((views) => views.flatMap((view) => view.models[agent] ?? []))
      .find((item) => item.id === candidate.model);
    const knownProvider = provider ?? everywhere.flat().find((view) => view.id === candidate.providerId);
    const hasAccountSourceName = !!candidate.accountId && !!fallback?.sourceName && fallback.sourceName !== candidate.providerId;
    const sourceName = hasAccountSourceName
      ? fallback!.sourceName!
      : provider?.name ?? (fallback?.sourceName && fallback.sourceName !== candidate.providerId
        ? fallback.sourceName : knownProvider?.name ?? fallback?.sourceName ?? candidate.providerId);
    return {
      provider,
      ...(includeRemoteCatalog && catalog ? { remoteCatalog: catalog } : {}),
      modelName: model?.name ?? (fallback?.modelName && fallback.modelName !== candidate.model
        ? fallback.modelName : knownModel?.name ?? fallback?.modelName ?? candidate.model),
      sourceName,
      sourceLabel: modelGroupSourceLabel({ sourceName, agentDeviceId: candidate.agentDeviceId }, locationName, t),
      ...(candidate.agentDeviceId ? { location: locationName(candidate.agentDeviceId) } : {}),
      known: !!provider,
      connected: catalog?.loading === true || (!!provider?.connected && !provider.suspended && !!model),
    };
  }, [catalogs, includeRemoteCatalog, locationName, pluginEngines, providers, receivedShares, t]);
}

export function useModelGroupSwitchOffer(
  sessionId: string | null | undefined,
  enabled: boolean,
  errorKey: string | null,
  modelKey: string,
  deviceId?: string | null,
  providerGroupExhausted = false,
  excludeCurrentModel = false,
): ModelGroupSwitchOffer | null {
  const [offer, setOffer] = useState<{ key: string; value: ModelGroupSwitchOffer } | null>(null);
  const key = enabled && sessionId
    ? `${deviceId ?? ''}\u0000${sessionId}\u0000${errorKey ?? ''}\u0000${modelKey}\u0000${providerGroupExhausted ? 1 : 0}\u0000${excludeCurrentModel ? 1 : 0}` : null;
  useEffect(() => {
    if (!key || !sessionId) return;
    let cancelled = false;
    const hint = {
      ...(providerGroupExhausted ? { providerGroupExhausted: true } : {}),
      ...(excludeCurrentModel ? { excludeCurrentModel: true } : {}),
    };
    const request = deviceId
      ? getDeviceModelGroupSwitchOffer(deviceId, sessionId, hint)
      : window.electronAPI.modelGroups.switchOffer({ sessionId, ...hint });
    request
      .then((value) => { if (!cancelled) setOffer(value ? { key, value } : null); })
      .catch((err: unknown) => log.warn('model group switch offer unavailable', err));
    return () => { cancelled = true; };
  }, [key, sessionId, deviceId, providerGroupExhausted, excludeCurrentModel]);
  return offer && offer.key === key ? offer.value : null;
}

export async function isModelGroupSwitchOfferCurrent(
  sessionId: string,
  offer: ModelGroupSwitchOffer,
  deviceId?: string | null,
  providerGroupExhausted = false,
  excludeCurrentModel = false,
): Promise<boolean> {
  try {
    const hint = {
      ...(providerGroupExhausted ? { providerGroupExhausted: true } : {}),
      ...(excludeCurrentModel ? { excludeCurrentModel: true } : {}),
    };
    const latest = deviceId
      ? await getDeviceModelGroupSwitchOffer(deviceId, sessionId, hint)
      : await window.electronAPI.modelGroups.switchOffer({ sessionId, ...hint });
    return !!latest && latest.agentKind === offer.agentKind && latest.providerId === offer.providerId && latest.model === offer.model
      && (latest.agentDeviceId ?? null) === (offer.agentDeviceId ?? null)
      && (latest.accountId ?? null) === (offer.accountId ?? null)
      && (latest.effort ?? null) === (offer.effort ?? null) && (latest.fastMode ?? false) === (offer.fastMode ?? false)
      && (latest.selection.deviceId ?? null) === (offer.selection.deviceId ?? null)
      && latest.selection.type === offer.selection.type && latest.selection.id === offer.selection.id;
  } catch (err) {
    log.warn('model group switch offer recheck failed', err);
    return false;
  }
}

export function writeModelGroupRouteNote(
  sessionId: string,
  result: ModelGroupResolveResult | null,
  keptModelName: string,
  t: TFunction,
  locale: string,
  locationName: ModelGroupLocationName,
  harnessName?: (route: { agentKind: ModelGroupCandidate['agentKind']; providerId: string }) => string | undefined,
): void {
  const built = buildModelGroupRouteNote(result, keptModelName, t, locale, locationName, harnessName);
  if (!built) return;
  const note: PluginModelRouteNote = built;
  const { messages } = window.electronAPI.localDb;
  void (async () => {
    let createdAt: number | undefined;
    for (let attempt = 0; attempt < 40 && createdAt === undefined; attempt += 1) {
      const rows = await messages.list(sessionId, { limit: 10 }).catch(() => null);
      const user = Array.isArray(rows)
        ? (rows as Array<{ role?: unknown; createdAt?: unknown }>).find((row) => row.role === 'user')
        : undefined;
      const userAt = typeof user?.createdAt === 'string' ? Date.parse(user.createdAt) : Number.NaN;
      if (Number.isFinite(userAt)) createdAt = userAt + 1;
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await messages.create(sessionId, {
      clientId: `model-group-route:${sessionId}`,
      role: 'assistant',
      content: '',
      agentMeta: { pluginModelRoute: note },
      ...(createdAt !== undefined ? { createdAt: new Date(createdAt).toISOString() } : {}),
    });
  })().catch((err: unknown) => log.warn('model group route note failed', err));
}

export {
  buildModelGroupRouteNote,
  modelGroupExceptionText,
  modelGroupSourceLabel,
  modelGroupWhyText,
  type ModelGroupLocationName,
} from '../../../shared/modelGroupRouteNoteText';
