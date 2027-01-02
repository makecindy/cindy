import { useCallback, useMemo } from 'react';
import type { AgentKind, CatalogModel, ProviderView } from '@cindy/model-providers';
import type { TFunction } from 'i18next';

import {
  attachedSourceRouteForPluginEngine,
  filterRemoteDeviceModelGroupsConfig,
  implicitSourceRouteSelection,
  isSourceRouteProviderId,
  withSourceRoutePluginEngines,
  withSourceRouteProviders,
  type SourceRoutePluginEngines,
  type SourceRouteProviders,
} from '@/features/model-groups/sourceRouteProviders';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { deviceDisplayName } from '@/lib/deviceName';
import type { PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { isDeviceModelVisible } from '@/lib/providerModels';

import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import {
  MODEL_GROUPS_DEFAULTS,
  type ModelGroupRoute,
  type ModelGroupSelection,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups';
import { isPluginEngineEffort, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import {
  buildModelGroupPickerRows,
  isModelGroupSelected,
  type ModelGroupsPickerDevice,
  type ModelGroupsPickerProps,
} from './ModelGroupsPickerSection';
import type { PluginEnginesPickerProps } from './PluginEnginesSection';
import { remoteAgentProviders } from './unifiedModelSelection';
import type { UnifiedModelPanelProps } from './UnifiedModelPanel';

export interface ModelSelectorRoutingModeInput {
  modelGroups?: ModelGroupsPickerProps;
  hasUnifiedSelect: boolean;
  providersOverride: boolean;
  sshCatalog: boolean;
  currentProviderId?: string | null;
  modelId: string;
  remoteAgentDeviceId: string | null;
  activePluginEngine?: { providerId: string; modelId: string; deviceId?: string | null } | null;
  catalogHostDeviceId?: string;
  homeDeviceId?: string;
  deviceIdProp?: string;
  checkSavedSource?: boolean;
}

export interface ModelSelectorRoutingMode {
  mergedSourceRoutesEnabled: boolean;
  homeSourceRouteConfig: ModelGroupsConfig | null;
  effectiveActive: ModelGroupSelection | null;
  activeExpandedRoute: ModelGroupRoute | null;
  activeSourceRouteAtOpen: boolean;
  customModelGroupActiveAtOpen: boolean;
  keepCurrentMember: boolean;
  sourceRouteCatalogHostId: string | undefined;
}

export function resolveModelSelectorRoutingMode(
  input: ModelSelectorRoutingModeInput,
): ModelSelectorRoutingMode {
  const {
    modelGroups,
    hasUnifiedSelect,
    providersOverride,
    sshCatalog,
    currentProviderId,
    modelId,
    remoteAgentDeviceId,
    activePluginEngine,
    catalogHostDeviceId,
    homeDeviceId,
    deviceIdProp,
    checkSavedSource = false,
  } = input;

  const mergedSourceRoutesEnabled =
    ((!!modelGroups?.onAttach && hasUnifiedSelect) || !!modelGroups?.onPickMerged)
    && !providersOverride
    && !sshCatalog;

  const homeSourceRouteConfig = mergedSourceRoutesEnabled
    ? modelGroups?.config ?? null
    : null;

  const explicitActive: ModelGroupSelection | null = (() => {
    const active = modelGroups?.active ?? null;
    if (!active) return null;
    if (!activePluginEngine || active.deviceId) return active;
    const route = modelGroups!.config.routes.find((item) => item.id === active.id);
    if (route?.parent) {
      return attachedSourceRouteForPluginEngine(modelGroups!.config, active, activePluginEngine);
    }
    return active;
  })();

  const implicitProviderId = activePluginEngine ? activePluginEngine.providerId : currentProviderId;
  const effectiveActive: ModelGroupSelection | null = explicitActive ?? (
    modelGroups?.onAttach && !providersOverride && !sshCatalog && !(checkSavedSource && implicitProviderId)
    && !modelGroups.memberPinned
      ? implicitSourceRouteSelection(
          modelGroups.config,
          activePluginEngine
            ? {
                agentKind: 'acp',
                providerId: activePluginEngine.providerId,
                model: activePluginEngine.modelId,
                agentDeviceId: activePluginEngine.deviceId ?? null,
              }
            : {
                providerId: currentProviderId,
                model: modelId,
                agentDeviceId: remoteAgentDeviceId,
              },
        )
      : null
  );

  const activeExpandedRoute = mergedSourceRoutesEnabled && effectiveActive && !effectiveActive.deviceId
    ? modelGroups!.config.routes.find(
        (route) => route.id === effectiveActive.id && !!route.parent && !route.hidden,
      ) ?? null
    : null;

  const activeSourceRouteAtOpen = !!activeExpandedRoute || modelGroups?.managedMeta?.isSourceRoute === true;
  const customModelGroupActiveAtOpen =
    (!!modelGroups?.managedMeta && !modelGroups.managedMeta.isSourceRoute)
    || (!!effectiveActive && !activeSourceRouteAtOpen && !modelGroups?.managedMeta?.isSourceRoute);
  const keepCurrentMember = !modelGroups?.onAttach && !activeSourceRouteAtOpen;
  const sourceRouteCatalogHostId = catalogHostDeviceId ?? homeDeviceId ?? deviceIdProp;

  return {
    mergedSourceRoutesEnabled,
    homeSourceRouteConfig,
    effectiveActive,
    activeExpandedRoute,
    activeSourceRouteAtOpen,
    customModelGroupActiveAtOpen,
    keepCurrentMember,
    sourceRouteCatalogHostId,
  };
}

export interface RemoteDeviceCatalogReachability {
  deviceId: string;
  providers: readonly ProviderView[];
}

export function resolveModelSelectorDeviceGroups(options: {
  devices: readonly ModelGroupsPickerDevice[] | undefined;
  remoteAgentGroups?: readonly RemoteDeviceCatalogReachability[];
  pluginEngines?: readonly { providerId: string; deviceId?: string }[];
  active?: ModelGroupSelection | null;
}): ModelGroupsPickerDevice[] {
  const { devices, remoteAgentGroups, pluginEngines, active } = options;
  if (!devices || devices.length === 0) return [];
  const remoteByDevice = remoteAgentGroups
    ? new Map(remoteAgentGroups.map((group) => [group.deviceId, group]))
    : null;
  return devices.flatMap((device) => {
    const activeRouteId = active?.deviceId === device.deviceId ? active.id : null;
    if (remoteByDevice && !remoteByDevice.has(device.deviceId) && !activeRouteId) return [];
    const remoteGroup = remoteByDevice?.get(device.deviceId);
    const remoteInvocableProviderIds = remoteGroup
      ? new Set(remoteGroup.providers.map((provider) => provider.id))
      : undefined;
    const remoteInvocablePluginProviderIds = remoteGroup && pluginEngines !== undefined
      ? new Set(
          pluginEngines
            .filter((engine) => engine.deviceId === device.deviceId)
            .map((engine) => engine.providerId),
        )
      : undefined;
    const filtered = filterRemoteDeviceModelGroupsConfig(device.config, {
      ...(remoteInvocableProviderIds ? { remoteInvocableProviderIds } : {}),
      ...(remoteInvocablePluginProviderIds ? { remoteInvocablePluginProviderIds } : {}),
      activeRouteId,
    });
    if (filtered.routes.length === 0) return [];
    return [{ ...device, config: filtered }];
  });
}

export function buildPanelModelGroups(options: {
  modelGroups: ModelGroupsPickerProps | undefined;
  mergedSourceRoutesEnabled: boolean;
  devices: readonly ModelGroupsPickerDevice[];
}): ModelGroupsPickerProps | undefined {
  const { modelGroups, mergedSourceRoutesEnabled, devices } = options;
  if (!modelGroups) return undefined;
  const config = mergedSourceRoutesEnabled
    ? { ...modelGroups.config, routes: modelGroups.config.routes.filter((route) => !route.parent) }
    : modelGroups.config;
  return {
    ...modelGroups,
    config,
    ...(devices.length > 0 ? { devices } : { devices: undefined }),
  };
}

export function resolveStoredSourceRouteIdentity(
  sourceRoutes: Pick<SourceRouteProviders, 'hit'>,
  providerId: string,
  storedModelId: string,
): { providerId: string; modelId: string } | null {
  if (!isSourceRouteProviderId(providerId)) return null;
  const hit = sourceRoutes.hit(providerId, storedModelId);
  if (!hit) return null;
  const localCandidate = !hit.candidate.agentDeviceId
    ? hit.candidate
    : hit.route.candidates.find((candidate) => !candidate.off && !candidate.agentDeviceId && candidate.agentKind !== 'acp');
  return localCandidate ? { providerId: localCandidate.providerId, modelId: localCandidate.model } : null;
}

export function resolveStoredSourceRouteAlias(
  sourceRoutes: Pick<SourceRouteProviders, 'mergedOf'>,
  sourceRoutesListed: boolean,
  providerId: string,
  storedModelId: string,
): { providerId: string; modelId: string } | null {
  if (!sourceRoutesListed) return null;
  return sourceRoutes.mergedOf(providerId, storedModelId, null);
}

export function resolveStoredPluginEngineIdentity(
  sourceRoutePluginEngines: Pick<SourceRoutePluginEngines, 'hit'>,
  providerId: string,
  storedModelId: string,
): { providerId: string; modelId: string; deviceId?: string } | null {
  if (!isSourceRouteProviderId(providerId)) return null;
  const hit = sourceRoutePluginEngines.hit(providerId, storedModelId);
  if (!hit) return null;
  const chosen = !hit.candidate.agentDeviceId
    ? hit.candidate
    : (hit.route.candidates.find((candidate) => !candidate.off && !candidate.agentDeviceId && candidate.agentKind === 'acp')
      ?? hit.candidate);
  return {
    providerId: chosen.providerId,
    modelId: chosen.model,
    ...(chosen.agentDeviceId ? { deviceId: chosen.agentDeviceId } : {}),
  };
}

export function resolveStoredPluginEngineAlias(
  sourceRoutePluginEngines: Pick<SourceRoutePluginEngines, 'mergedOf'>,
  sourceRoutesListed: boolean,
  providerId: string,
  storedModelId: string,
  deviceId?: string | null,
): { providerId: string; modelId: string } | null {
  if (!sourceRoutesListed) return null;
  return sourceRoutePluginEngines.mergedOf(providerId, storedModelId, deviceId ?? null);
}

export function buildMergedPickContext(
  effort?: string | null,
  fast?: boolean | 'ultrafast',
  taskEffort?: true,
): { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' } {
  return {
    ...(effort ? { effort } : {}),
    ...(effort && taskEffort ? { taskEffort: true as const } : {}),
    ...(fast ? { fastMode: fast === 'ultrafast' ? 'ultrafast' : true } : {}),
  };
}

export function applyDraftRouteTaskEffort<T extends void | boolean | Promise<void | boolean>>(
  applied: T,
  taskEffort?: string,
  onTaskEffortChange?: (effort: string) => void,
): T {
  if (!taskEffort || !onTaskEffortChange) return applied;
  const record = (ok: void | boolean) => {
    if (ok !== false) onTaskEffortChange(taskEffort);
  };
  if (applied instanceof Promise) void applied.then(record);
  else record(applied);
  return applied;
}

export function applyDraftSourceRouteAttach<T extends void | boolean | Promise<void | boolean>>(
  applied: T,
  routeId: string,
  onAttach?: ModelGroupsPickerProps['onAttach'],
  taskEffort?: string,
): T {
  const attach = (ok: void | boolean) => {
    if (ok === false || !onAttach) return;
    const selection = { type: 'route' as const, id: routeId };
    if (taskEffort) onAttach(selection, taskEffort);
    else onAttach(selection);
  };
  if (applied instanceof Promise) void applied.then(attach);
  else attach(applied);
  return applied;
}

export function invokeMergedRoutePick(
  pickMerged: NonNullable<ModelGroupsPickerProps['onPickMerged']>,
  routeId: string,
  context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' },
  onCommitted?: () => void,
): boolean | Promise<boolean> {
  const result = pickMerged({ type: 'route', id: routeId }, context);
  const finish = (applied: void | boolean): boolean => {
    const ok = applied !== false;
    if (ok) onCommitted?.();
    return ok;
  };
  if (result && typeof result === 'object' && 'then' in result) {
    return Promise.resolve(result).then(finish, () => false);
  }
  return finish(result);
}

export interface ModelSelectorTriggerRoutingInput {
  modelGroups?: ModelGroupsPickerProps;
  pendingSelection?: boolean;
  hasUnifiedSelect: boolean;
  providersOverride: boolean;
  sshCatalog: boolean;
  checkSavedSource: boolean;
  currentProviderId?: string | null;
  activeSourceId?: string | null;
  modelId: string;
  agentDeviceId: string | null;
  activePluginEngine?: { providerId: string; modelId: string; deviceId?: string | null } | null;
  t: TFunction;
}

export interface ModelSelectorTriggerRouting {
  effectiveTriggerModelGroup: ModelGroupSelection | null;
  activeSourceRouteName: string | null;
  activeManagedRouteName: string | null;
  activeRouteBadgeName: string | null;
  shownModelGroupRow: ReturnType<typeof buildModelGroupPickerRows>[number] | null;
}

export function resolveModelSelectorTriggerRouting(
  input: ModelSelectorTriggerRoutingInput,
): ModelSelectorTriggerRouting {
  const {
    modelGroups,
    hasUnifiedSelect,
    providersOverride,
    sshCatalog,
    checkSavedSource,
    currentProviderId,
    activeSourceId,
    modelId,
    agentDeviceId,
    activePluginEngine,
    t,
  } = input;

  const mode = resolveModelSelectorRoutingMode({
    modelGroups,
    hasUnifiedSelect,
    providersOverride,
    sshCatalog,
    currentProviderId: currentProviderId ?? activeSourceId,
    modelId,
    remoteAgentDeviceId: agentDeviceId,
    activePluginEngine,
    checkSavedSource,
  });

  const activeSourceRouteName =
    (modelGroups?.onAttach || modelGroups?.onPickMerged) && mode.effectiveActive && !mode.effectiveActive.deviceId
      ? modelGroups.config.routes.find(
          (route) => route.id === mode.effectiveActive!.id && !route.hidden,
        )?.parent?.name ?? null
      : null;

  const pendingRoute = modelGroups?.managedMeta?.pendingSwitch === true;
  const supersededRoute = pendingRoute && input.pendingSelection;
  const pendingLocalSourceRoute = pendingRoute
    && modelGroups?.managedMeta?.isSourceRoute === true
    && !modelGroups?.active?.deviceId
    ? modelGroups.config.routes.find((route) => route.id === modelGroups.managedMeta?.selection.id)
    : undefined;
  const pendingSourceRouteUnavailable = !!pendingLocalSourceRoute
    && !pendingLocalSourceRoute.candidates.some((candidate) => !candidate.off);
  const activeManagedRouteName = pendingRoute ? null : modelGroups?.managedMeta?.routeName ?? null;
  const isManagedCustomRoute = !!modelGroups?.managedMeta && !modelGroups.managedMeta.isSourceRoute;
  const activeRouteBadgeName = supersededRoute ? null : activeSourceRouteName
    ?? (modelGroups?.managedMeta?.isSourceRoute ? modelGroups.managedMeta.routeName : null);

  const activeModelGroupDevice = modelGroups?.active?.deviceId
    ? modelGroups.devices?.find((device) => device.deviceId === modelGroups.active?.deviceId)
    : undefined;

  const activeModelGroupRow = modelGroups?.active
    ? (activeModelGroupDevice
        ? buildModelGroupPickerRows(
            filterRemoteDeviceModelGroupsConfig(activeModelGroupDevice.config, {
              activeRouteId: modelGroups.active.id,
            }),
            t,
            activeModelGroupDevice.deviceId,
          ).map((row) => ({ ...row, name: `${row.name} · ${activeModelGroupDevice.name}` }))
        : buildModelGroupPickerRows(modelGroups.config ?? MODEL_GROUPS_DEFAULTS, t)
      ).find((row) => isModelGroupSelected(modelGroups.active, row.selection)) ?? null
    : null;

  const shownModelGroupRow =
    supersededRoute ? null
    : pendingRoute ? (pendingSourceRouteUnavailable || (modelGroups?.active?.deviceId && !activeModelGroupDevice) ? null : activeModelGroupRow) ?? {
        selection: modelGroups!.managedMeta!.selection,
        name: modelGroups!.managedMeta!.routeName,
        hint: '',
        hintWithoutEffort: '',
      }
    : modelGroups?.managedMeta?.isSourceRoute || (activeModelGroupRow?.parent && (modelGroups?.onAttach || modelGroups?.onPickMerged))
      ? null
      : activeModelGroupRow ?? (isManagedCustomRoute && modelGroups?.managedMeta
          ? {
              selection: modelGroups.managedMeta.selection,
              name: modelGroups.managedMeta.routeName,
              hint: '',
              hintWithoutEffort: '',
            }
          : null);

  return {
    effectiveTriggerModelGroup: mode.effectiveActive,
    activeSourceRouteName,
    activeManagedRouteName,
    activeRouteBadgeName,
    shownModelGroupRow,
  };
}

export interface UseModelSelectorSmartRoutingOptions<TUnifiedSelect extends {
  providerId: string;
  modelId: string;
  effort?: string;
  fast: boolean | 'ultrafast';
  agentDevice?: { deviceId: string; name: string } | null;
}> {
  modelGroupsProp?: ModelGroupsPickerProps;
  pendingSelection?: boolean;
  routingMode: ModelSelectorRoutingMode;
  onUnifiedSelectProp?: (selection: TUnifiedSelect) => void | boolean | Promise<void | boolean>;
  currentProviderIdProp?: string | null;
  modelId: string;
  remoteAgent?: {
    devices: readonly { deviceId: string; name?: string | null }[];
    selectedDeviceId: string | null;
  };
  remoteBrowseActive: boolean;
  listedProviders: ProviderView[];
  homeBaseProviders: ProviderView[];
  pluginEngines?: PluginEnginesPickerProps;
  t: TFunction;
}

export function useModelSelectorSmartRouting<TUnifiedSelect extends {
  providerId: string;
  modelId: string;
  effort?: string;
  fast: boolean | 'ultrafast';
  agentDevice?: { deviceId: string; name: string } | null;
}>(options: UseModelSelectorSmartRoutingOptions<TUnifiedSelect>) {
  const {
    modelGroupsProp,
    pendingSelection = false,
    routingMode,
    onUnifiedSelectProp,
    currentProviderIdProp,
    modelId,
    remoteAgent,
    remoteBrowseActive,
    listedProviders,
    homeBaseProviders,
    pluginEngines,
    t,
  } = options;

  const remoteAgentDeviceId = remoteAgent?.selectedDeviceId ?? null;
  const listMembers = !!modelGroupsProp?.listMembers;

  const {
    mergedSourceRoutesEnabled,
    homeSourceRouteConfig,
    effectiveActive: effectiveModelGroupsActive,
    activeSourceRouteAtOpen,
    keepCurrentMember,
    sourceRouteCatalogHostId,
  } = routingMode;

  const sourceRoutesListed = !!homeSourceRouteConfig && !remoteBrowseActive;
  const sourceRouteConfig = sourceRoutesListed ? homeSourceRouteConfig : null;

  const sourceRouteRemoteIds = useMemo(
    () => [
      ...new Set(
        (homeSourceRouteConfig?.sourceRoutes ?? [])
          .filter((route) => !route.hidden)
          .flatMap((route) =>
            route.sources.flatMap((source) => (
              !source.off && source.agentDeviceId && !pluginEngineKeyFromProviderId(source.providerId)
                ? [source.agentDeviceId]
                : []
            )),
          ),
      ),
    ],
    [homeSourceRouteConfig],
  );
  const sourceRouteRemoteCatalogKeys = useMemo(
    () => sourceRouteRemoteIds.map((id) => modelCatalogKey(id, sourceRouteCatalogHostId) ?? id),
    [sourceRouteRemoteIds, sourceRouteCatalogHostId],
  );
  const sourceRouteRemoteCatalogs = useDevicesProviders(sourceRouteRemoteCatalogKeys, {
    retainDisplaySnapshot: true,
  });
  const sourceRouteRemote = useMemo(
    () =>
      new Map(
        sourceRouteRemoteIds.flatMap((id, index) => {
          const catalog = sourceRouteRemoteCatalogs.get(sourceRouteRemoteCatalogKeys[index]);
          return catalog ? ([[id, remoteAgentProviders(catalog.providers)] as const]) : [];
        }),
      ),
    [sourceRouteRemoteIds, sourceRouteRemoteCatalogKeys, sourceRouteRemoteCatalogs],
  );
  const sourceRouteRemoteVisibilityOverrides = useMemo(
    () =>
      new Map(
        sourceRouteRemoteIds.flatMap((id, index) => {
          const catalog = sourceRouteRemoteCatalogs.get(sourceRouteRemoteCatalogKeys[index]);
          return catalog ? ([[id, catalog.modelVisibilityOverrides] as const]) : [];
        }),
      ),
    [sourceRouteRemoteIds, sourceRouteRemoteCatalogKeys, sourceRouteRemoteCatalogs],
  );

  const sourceRoutePluginCurrent = useMemo(
    () =>
      pluginEngines?.active
        ? { ...pluginEngines.active, keepMember: keepCurrentMember }
        : null,
    [pluginEngines?.active, keepCurrentMember],
  );

  const sourceRouteLabel = useCallback(
    (name: string, count: number) => t('modelGroups.picker.mergedLabel', { name, count }),
    [t],
  );

  const sourceRoutes = useMemo(
    () => withSourceRouteProviders(listedProviders, sourceRouteConfig, sourceRouteRemote, sourceRouteLabel),
    [listedProviders, sourceRouteConfig, sourceRouteRemote, sourceRouteLabel],
  );

  const homeSourceRoutes = useMemo(
    () => withSourceRouteProviders(homeBaseProviders, homeSourceRouteConfig, sourceRouteRemote, sourceRouteLabel),
    [homeBaseProviders, homeSourceRouteConfig, sourceRouteRemote, sourceRouteLabel],
  );

  const sourceRoutePluginEngines = useMemo<SourceRoutePluginEngines>(
    () => withSourceRoutePluginEngines(pluginEngines?.engines ?? [], homeSourceRouteConfig, sourceRoutePluginCurrent, sourceRouteLabel, listMembers),
    [pluginEngines?.engines, homeSourceRouteConfig, sourceRoutePluginCurrent, sourceRouteLabel, listMembers],
  );

  const currentProviderId =
    sourceRoutes.shownAs(currentProviderIdProp, effectiveModelGroupsActive?.id, remoteAgentDeviceId) ?? currentProviderIdProp;
  const shownModelId =
    (isSourceRouteProviderId(currentProviderId)
      ? sourceRoutes.shownModelId(currentProviderIdProp, modelId, effectiveModelGroupsActive?.id, remoteAgentDeviceId)
      : null) ?? modelId;

  const activeSourceRoute =
    !!effectiveModelGroupsActive
    && (homeSourceRoutes.shownAs(null, effectiveModelGroupsActive.id) !== null
      || sourceRoutes.shownAs(null, effectiveModelGroupsActive.id) !== null
      || sourceRoutePluginEngines.shownAs(null, effectiveModelGroupsActive.id) !== null);

  const attachSourceRoute = modelGroupsProp?.onAttach;
  const attachSourceModel = modelGroupsProp?.onAttachSourceModel;
  const pickMerged = modelGroupsProp?.onPickMerged;

  const customRouteActive =
    (!!modelGroupsProp?.managedMeta && !modelGroupsProp.managedMeta.isSourceRoute)
    || (!!effectiveModelGroupsActive && !!modelGroupsProp?.active && !activeSourceRoute && !modelGroupsProp.managedMeta?.isSourceRoute);
  const pendingManagedRoute = modelGroupsProp?.managedMeta?.pendingSwitch === true && !pendingSelection;
  const deferredManagedEffort = pendingManagedRoute ? modelGroupsProp?.managedMeta?.deferredEffort : undefined;
  const deferredManagedFastMode = pendingManagedRoute ? modelGroupsProp?.managedMeta?.deferredFastMode : undefined;
  const pendingSourceRouteAgent = useMemo<AgentKind | null>(() => {
    if (!pendingManagedRoute || !modelGroupsProp?.managedMeta?.isSourceRoute || !isSourceRouteProviderId(currentProviderId)) {
      return null;
    }
    const hit = sourceRoutes.hit(currentProviderId, shownModelId);
    if (!hit || hit.candidate.agentKind === 'acp') return null;
    return hit.candidate.agentKind === 'cc' ? 'claude-code' : hit.candidate.agentKind;
  }, [pendingManagedRoute, modelGroupsProp?.managedMeta?.isSourceRoute, currentProviderId, shownModelId, sourceRoutes]);
  const effectivePluginEngines = useMemo<PluginEnginesPickerProps | undefined>(() => {
    if (!pluginEngines) return undefined;
    const mapSelection = (sel: PluginEnginesPickerProps['active']): PluginEnginesPickerProps['active'] => {
      if (!sel || customRouteActive) return null;
      const shown = sourceRoutePluginEngines.shownAs(sel.providerId, effectiveModelGroupsActive?.id, sel.deviceId);
      if (!shown) return sel;
      return { ...sel, providerId: shown, deviceId: undefined };
    };
    const active: PluginEnginesPickerProps['active'] = (() => {
      if (customRouteActive) return null;
      if (pendingManagedRoute) {
        const pendingProviderId = sourceRoutePluginEngines.shownAs(null, effectiveModelGroupsActive?.id);
        const pendingModelId = sourceRoutePluginEngines.shownModelId(effectiveModelGroupsActive?.id);
        if (!pendingProviderId || !pendingModelId) return null;
        return {
          providerId: pendingProviderId,
          modelId: pendingModelId,
          ...(isPluginEngineEffort(deferredManagedEffort) ? { effort: deferredManagedEffort } : {}),
          ...(deferredManagedFastMode ? { fastMode: deferredManagedFastMode } : {}),
        };
      }
      return mapSelection(pluginEngines.active);
    })();
    const routeTaskEffortOnChange = modelGroupsProp?.taskEffort?.onChange;
    const wrapPluginSelect = (
      selectDirect: PluginEnginesPickerProps['onSelect'],
      selectMerged: PluginEnginesPickerProps['onSelect'] = selectDirect,
      effortOnly = false,
    ) => (selection: PluginEngineSelection) => {
      const hit = sourceRoutePluginEngines.hit(selection.providerId, selection.modelId);
      if (!hit) return selectDirect(selection);
      if (pickMerged) {
        return invokeMergedRoutePick(
          pickMerged,
          hit.route.id,
          buildMergedPickContext(selection.effort, selection.fastMode, true),
        );
      }
      const activeEngineMatchesHitRoute =
        effortOnly
        && !customRouteActive
        && activeSourceRoute
        && effectiveModelGroupsActive?.id === hit.route.id
        && Boolean(pluginEngines.active)
        && Boolean(modelGroupsProp?.config)
        && Boolean(
          attachedSourceRouteForPluginEngine(
            modelGroupsProp!.config,
            { type: 'route', id: hit.route.id },
            {
              providerId: pluginEngines.active!.providerId,
              modelId: pluginEngines.active!.modelId,
              deviceId: pluginEngines.active!.deviceId,
            },
          ),
        );
      if (activeEngineMatchesHitRoute) {
        const currentActive = pluginEngines.active!;
        const applied = selectMerged({
          ...selection,
          providerId: currentActive.providerId,
          modelId: currentActive.modelId,
          ...(currentActive.deviceId ? { deviceId: currentActive.deviceId } : { deviceId: undefined }),
        });
        const speedOnly = selection.effort === currentActive.effort
          && (selection.fastMode ?? false) !== (currentActive.fastMode ?? false);
        return applyDraftRouteTaskEffort(applied, speedOnly ? undefined : selection.effort, routeTaskEffortOnChange);
      }
      const concreteSelection = {
        ...selection,
        providerId: hit.candidate.providerId,
        modelId: hit.candidate.model,
        ...(hit.candidate.agentDeviceId ? { deviceId: hit.candidate.agentDeviceId } : { deviceId: undefined }),
      };
      if (pluginEngines.onSelectMerged) return pluginEngines.onSelectMerged(concreteSelection, hit.route.id);
      const applied = selectMerged(concreteSelection);
      return applyDraftSourceRouteAttach(applied, hit.route.id, attachSourceRoute, selection.effort);
    };
    return {
      ...pluginEngines,
      engines: sourceRoutePluginEngines.engines,
      active,
      running: mapSelection(pluginEngines.running ?? null),
      onSelect: wrapPluginSelect(pluginEngines.onSelect),
      ...(pluginEngines.onSelectConfigure
        ? { onSelectConfigure: wrapPluginSelect(pluginEngines.onSelectConfigure, pluginEngines.onSelectConfigure, true) }
        : {}),
      ...(pluginEngines.onSelectEffort ? { onSelectEffort: wrapPluginSelect(activeSourceRoute || customRouteActive ? (pluginEngines.onSelectConfigure ?? pluginEngines.onSelect) : pluginEngines.onSelectEffort, pluginEngines.onSelectEffort, true) } : {}),
    };
  }, [
    pluginEngines,
    sourceRoutePluginEngines,
    effectiveModelGroupsActive?.id,
    modelGroupsProp?.config,
    modelGroupsProp?.taskEffort?.onChange,
    pickMerged,
    attachSourceRoute,
    customRouteActive,
    activeSourceRoute,
    pendingManagedRoute,
    deferredManagedEffort,
    deferredManagedFastMode,
  ]);

  const resolveStoredProviderAlias = useCallback(
    (providerId: string, storedModelId: string) =>
      resolveStoredSourceRouteAlias(sourceRoutes, sourceRoutesListed, providerId, storedModelId),
    [sourceRoutes, sourceRoutesListed],
  );

  const resolveStoredIdentity = useCallback(
    (providerId: string, storedModelId: string) =>
      resolveStoredSourceRouteIdentity(sourceRoutes, providerId, storedModelId),
    [sourceRoutes],
  );

  const resolveStoredPluginAlias = useCallback(
    (providerId: string, storedModelId: string, deviceId?: string | null) =>
      resolveStoredPluginEngineAlias(sourceRoutePluginEngines, sourceRoutesListed, providerId, storedModelId, deviceId),
    [sourceRoutePluginEngines, sourceRoutesListed],
  );

  const resolveStoredPluginIdentity = useCallback(
    (providerId: string, storedModelId: string) =>
      resolveStoredPluginEngineIdentity(sourceRoutePluginEngines, providerId, storedModelId),
    [sourceRoutePluginEngines],
  );

  const onUnifiedSelect = useMemo<typeof onUnifiedSelectProp>(
    () =>
      onUnifiedSelectProp && ((selection) => {
        const hit = sourceRoutes.hit(selection.providerId, selection.modelId);
        if (!hit) return onUnifiedSelectProp(selection);
        if (pickMerged) {
          return pickMerged(
            { type: 'route', id: hit.route.id },
            buildMergedPickContext(selection.effort, selection.fast),
          );
        }
        const location = hit.candidate.agentDeviceId;
        const applied = onUnifiedSelectProp({
          ...selection,
          providerId: hit.candidate.providerId,
          modelId: hit.candidate.model,
          ...(location
            ? { agentDevice: { deviceId: location, name: deviceDisplayName(location, undefined, remoteAgent?.devices ?? []) } }
            : {}),
        });
        return applyDraftSourceRouteAttach(applied, hit.route.id, attachSourceModel
          ? (route) => attachSourceModel(route, selection)
          : attachSourceRoute);
      }),
    [onUnifiedSelectProp, sourceRoutes, attachSourceRoute, attachSourceModel, pickMerged, remoteAgent?.devices],
  );

  const checkSourceRouteVisibility = useCallback(
    (
      providerId: string,
      model: { id: string; defaultEnabled?: boolean },
      agent: AgentKind,
      checkHostMember: (memberProviderId: string, memberModel: CatalogModel, memberAgent: AgentKind) => boolean,
      target: 'active' | 'home' = 'active',
    ): boolean | null => {
      const projection = target === 'home' ? homeSourceRoutes : sourceRoutes;
      return projection.isModelVisible(providerId, model.id, agent, (member) => {
        if (!member.agentDeviceId) {
          return checkHostMember(member.providerId, member.model, member.agent);
        }
        return isDeviceModelVisible(
          sourceRouteRemoteVisibilityOverrides.get(member.agentDeviceId),
          member.agent,
          member.providerId,
          member.model,
        );
      });
    },
    [sourceRoutes, homeSourceRoutes, sourceRouteRemoteVisibilityOverrides],
  );

  const tryPickMergedBuiltIn = useCallback(
    (
      providerId: string,
      chosenModelId: string,
      options: {
        effort?: string;
        taskEffort?: true;
        fast?: boolean | 'ultrafast';
        onCommitted?: () => void;
      },
    ): boolean | Promise<boolean> | null => {
      if (!pickMerged) return null;
      const hit = sourceRoutes.hit(providerId, chosenModelId);
      if (!hit) return null;
      return invokeMergedRoutePick(
        pickMerged,
        hit.route.id,
        buildMergedPickContext(options.effort, options.fast, options.taskEffort),
        options.onCommitted,
      );
    },
    [pickMerged, sourceRoutes],
  );

  const wrapSessionEngineFilter = useCallback(
    (
      baseSessionEngineFilter: UnifiedModelPanelProps['sessionEngineFilter'],
      onDismissSelect: () => void,
    ): UnifiedModelPanelProps['sessionEngineFilter'] => {
      if (!baseSessionEngineFilter || !pickMerged) return baseSessionEngineFilter;
      return {
        ...baseSessionEngineFilter,
        onCrossEngineSelect: (args) => {
          const picked = tryPickMergedBuiltIn(args.providerId, args.modelId, {
            effort: args.effort || undefined,
            fast: args.fast,
            onCommitted: onDismissSelect,
          });
          return picked !== null ? picked : baseSessionEngineFilter.onCrossEngineSelect(args);
        },
        onCrossEngineConfigure: (args) => {
          const picked = tryPickMergedBuiltIn(args.providerId, args.modelId, {
            effort: args.effort || undefined,
            ...(args.effort ? { taskEffort: true as const } : {}),
            fast: args.fast,
          });
          return picked !== null ? picked : (baseSessionEngineFilter.onCrossEngineConfigure?.(args) ?? false);
        },
      };
    },
    [pickMerged, tryPickMergedBuiltIn],
  );

  return {
    mergedSourceRoutesEnabled,
    effectiveModelGroupsActive,
    activeSourceRouteAtOpen,
    sourceRoutesListed,
    sourceRouteRemoteCatalogs,
    sourceRoutes,
    homeSourceRoutes,
    sourceRoutePluginEngines,
    currentProviderId,
    shownModelId,
    activeSourceRoute,
    pendingManagedRoute,
    pendingSourceRouteAgent,
    effectivePluginEngines,
    resolveStoredProviderAlias,
    resolveStoredIdentity,
    resolveStoredPluginAlias,
    resolveStoredPluginIdentity,
    onUnifiedSelect,
    checkSourceRouteVisibility,
    tryPickMergedBuiltIn,
    wrapSessionEngineFilter,
  };
}
