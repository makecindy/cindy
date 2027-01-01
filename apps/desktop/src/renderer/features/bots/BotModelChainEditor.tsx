import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';

import { DefaultOverrideControls } from '@/components/settings/DefaultOverrideControls';
import { SettingsRow } from '@/components/ui/settings-rows';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useControlledModelLocations } from '@/hooks/useControlledModelLocations';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import {
  findPluginEngine,
  requestPluginEnginesRefresh,
  useDevicesPluginEngines,
  usePluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { deviceDisplayName } from '@/lib/deviceName';
import {
  controlledPluginEngineSources,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  remotePluginEngineChoices,
  type PluginEngineChoice,
  type PluginEngineSelection,
  type PluginEngineSource,
} from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { providerAccountLabel, providerDisplayName } from '@/lib/providerDisplayName';
import { toast } from '@/lib/toast';
import { ModelRouteSelector } from '@/components/new-chat/ModelRouteSelector';
import { MODEL_FIELD_MIN_WIDTH_CLASS } from '@/components/new-chat/modelFieldWidth';
import { cn } from '@/lib/utils';
import type { MakerVendor } from '@/lib/ccAgent.types';
import { previewModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import {
  BOT_MODEL_CHAIN_MAX,
  type BotHarness,
  type BotModelRoute,
} from '../../../shared/botModelChain';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { MODEL_GROUPS_DEFAULTS, type ModelGroupSelection, type ModelGroupsConfig } from '../../../shared/modelGroups';
import { isPluginEngineEffort } from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { useBotTranslation } from './botPronounContext';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

function vendorFor(harness: BotHarness): 'cc' | 'codex' | 'pi' {
  return harness === 'claude' ? 'cc' : harness === 'acp' ? 'pi' : harness;
}

function harnessFor(vendor: 'cc' | 'codex' | 'pi' | 'acp'): BotHarness {
  return vendor === 'cc' ? 'claude' : vendor;
}

function agentKindFor(vendor: 'cc' | 'codex' | 'pi'): AgentKind {
  return vendor === 'cc' ? 'claude-code' : vendor;
}

export function BotModelChainEditor({
  'data-setting-id': settingId,
  value,
  onChange: onValueChange,
  disabled = false,
  hiddenVendors = [],
  remote = false,
  allowPluginEngines = true,
  deviceId,
  label,
  onRestoreDefault,
  onNavigateToProviders,
  layout = 'inline',
  settingsRows,
  hostModelGroups,
}: {
  'data-setting-id'?: string;
  value: BotModelRoute[];
  onChange: (next: BotModelRoute[]) => void;
  disabled?: boolean;
  hiddenVendors?: MakerVendor[];
  remote?: boolean;
  allowPluginEngines?: boolean;
  deviceId?: string;
  label?: string;
  onRestoreDefault?: () => void;
  onNavigateToProviders?: () => void;
  layout?: 'inline' | 'settings';
  settingsRows?: { primaryLabel: string; primaryHint?: string; primaryLead?: ReactNode; hideCustomizedBadge?: boolean };
  hostModelGroups?: ModelGroupsConfig;
}) {
  const { t } = useBotTranslation();
  const catalog = useDeviceProviders(deviceId);
  const routes = value.slice(0, BOT_MODEL_CHAIN_MAX);
  const onChange = (next: BotModelRoute[]) => {
    if (!disabled) onValueChange(next);
  };
  const visibleVendors = (['pi', 'codex', 'cc'] as const)
    .filter((vendor) => !hiddenVendors.includes(vendor));
  const unifiedAgents = visibleVendors.map(agentKindFor);
  const selfDeviceId = useOptionalAuthDeviceId();
  const { devices: selectableDevices } = useSelectableDevices();
  const rememberedPluginEngineDeviceIds = useMemo(() => {
    const ids: string[] = [];
    for (const route of routes) {
      if (route.harness === 'acp' && route.agentDeviceId && !ids.includes(route.agentDeviceId)) {
        ids.push(route.agentDeviceId);
      }
    }
    return ids;
  }, [routes]);
  const {
    pluginEngineDevices: sharedPluginEngineDevices = [],
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
  } = useProviderShareAgentDevices(rememberedPluginEngineDeviceIds, deviceId);

  const pluginEnginesAllowed = !remote && allowPluginEngines;
  const hostLocations = useControlledModelLocations(
    pluginEnginesAllowed && deviceId ? deviceId : undefined,
    selfDeviceId,
  );
  const localPluginEnginesNeeded = pluginEnginesAllowed
    && (!deviceId || (!!selfDeviceId && rememberedPluginEngineDeviceIds.includes(selfDeviceId) && hostLocations === undefined));
  const localPluginEngines = usePluginEngines(localPluginEnginesNeeded);
  const {
    engines: remoteHostPluginEngines,
    refresh: refreshRemoteHostPluginEngines,
  } = useRemotePluginEngines(
    pluginEnginesAllowed && deviceId ? deviceId : undefined,
    pluginEnginesAllowed && deviceId ? 'once' : false,
  );
  const pluginEngineDevicesKey = pluginEnginesAllowed
    ? JSON.stringify(
        !deviceId
          ? [
              ...selectableDevices
                .filter((device) => !isProviderShareAgentDeviceId(device.deviceId) && !isSharedTaskPeer(device.deviceId)
                  && (device.online || rememberedPluginEngineDeviceIds.includes(device.deviceId)))
                .map(({ deviceId: id, name }): [string, string | null, string?] => [id, name ?? null]),
              ...sharedPluginEngineDevices
                .map(({ deviceId: id, name }): [string, string | null, string?] => [id, name || null]),
              ...rememberedPluginEngineDeviceIds
                .filter((id) => isProviderShareAgentDeviceId(id)
                  && !sharedPluginEngineDevices.some((item) => item.deviceId === id))
                .map((id): [string, string | null, string?] => [id, providerShareDeviceName?.(id) ?? null]),
            ]
          : hostLocations !== undefined
            ? (() => {
                const sources = controlledPluginEngineSources(
                  deviceId,
                  hostLocations.map(({ agentDeviceId, name, favoriteSource }) => ({
                    deviceId: agentDeviceId,
                    name,
                    ...(favoriteSource ? { favoriteSource } : {}),
                  })),
                  (id) => (isReceivedProviderShare?.(id) ? providerShareDeviceName?.(id) : null),
                );
                const existingIds = new Set(sources.map((source) => source.deviceId));
                for (const id of rememberedPluginEngineDeviceIds) {
                  if (id === deviceId || isSharedTaskPeer(id) || existingIds.has(id)) continue;
                  const catalogueKey = modelCatalogKey(id, deviceId);
                  if (!catalogueKey) continue;
                  const shareName = isProviderShareAgentDeviceId(id) && isReceivedProviderShare?.(id)
                    ? providerShareDeviceName?.(id)
                    : null;
                  sources.push({
                    deviceId: id,
                    name: shareName ?? selectableDevices.find((item) => item.deviceId === id)?.name ?? null,
                    catalogueKey,
                  });
                }
                return sources.map(({ deviceId: id, name, catalogueKey }): [string, string | null, string?] => [
                  id,
                  name ?? null,
                  catalogueKey,
                ]);
              })()
            : rememberedPluginEngineDeviceIds
                .filter((id) => id !== deviceId && id !== selfDeviceId && !isSharedTaskPeer(id))
                .map((id): [string, string | null, string?] => [
                  id,
                  selectableDevices.find((item) => item.deviceId === id)?.name
                    ?? providerShareDeviceName?.(id)
                    ?? null,
                ]),
      )
    : '[]';
  const pluginEngineDevices = useMemo<readonly PluginEngineSource[]>(
    () => (JSON.parse(pluginEngineDevicesKey) as Array<[string, string | null, string?]>)
      .map(([id, name, catalogueKey]) => ({ deviceId: id, name, ...(catalogueKey ? { catalogueKey } : {}) })),
    [pluginEngineDevicesKey],
  );
  const pluginEngineCatalogueKeys = useMemo(
    () => pluginEngineDevices.map((device) => device.catalogueKey ?? device.deviceId),
    [pluginEngineDevices],
  );
  const { catalogues: devicePluginEngines, read: readDevicePluginEngines } = useDevicesPluginEngines(pluginEngineCatalogueKeys);
  const rememberedPluginEngineDevicesKey = useMemo(
    () => pluginEngineDevices
      .filter((device) => rememberedPluginEngineDeviceIds.includes(device.deviceId))
      .map((device) => device.catalogueKey ?? device.deviceId)
      .join('\n'),
    [rememberedPluginEngineDeviceIds, pluginEngineDevices],
  );
  useEffect(() => {
    if (!rememberedPluginEngineDevicesKey) return;
    for (const id of rememberedPluginEngineDevicesKey.split('\n')) readDevicePluginEngines(id);
  }, [rememberedPluginEngineDevicesKey, readDevicePluginEngines]);

  const remoteDisable = useRemoteProviderDisable();
  const pluginEngineChoices = useMemo<readonly PluginEngineChoice[]>(() => {
    if (!pluginEnginesAllowed) return [];
    const remoteChoices = remotePluginEngineChoices(
      pluginEngineDevices,
      devicePluginEngines,
      deviceDisplayName,
      localPluginEngines,
      deviceId ? undefined : remoteDisable,
    );
    if (deviceId) {
      const own: PluginEngineChoice[] = [...(remoteHostPluginEngines ?? [])];
      const base: PluginEngineChoice[] = remoteChoices.length ? [...own, ...remoteChoices] : own;
      for (const route of routes) {
        if (route.harness !== 'acp' || !route.providerId || !route.agentDeviceId || route.agentDeviceId === deviceId) continue;
        if (base.some((item) => item.providerId === route.providerId && item.deviceId === route.agentDeviceId)) continue;
        const catalogueKey = pluginEngineDevices.find((item) => item.deviceId === route.agentDeviceId)?.catalogueKey
          ?? route.agentDeviceId;
        const source = devicePluginEngines.get(catalogueKey)
          ?? (route.agentDeviceId === selfDeviceId && hostLocations === undefined ? localPluginEngines : []);
        const engine = findPluginEngine(source, route.providerId);
        if (!engine) continue;
        const name = pluginEngineDevices.find((item) => item.deviceId === route.agentDeviceId)?.name
          ?? selectableDevices.find((item) => item.deviceId === route.agentDeviceId)?.name
          ?? providerShareDeviceName?.(route.agentDeviceId)
          ?? undefined;
        base.push({ ...engine, deviceId: route.agentDeviceId, deviceName: deviceDisplayName(route.agentDeviceId, name) });
      }
      return base;
    }
    return remoteChoices.length ? [...localPluginEngines, ...remoteChoices] : localPluginEngines;
  }, [
    pluginEnginesAllowed,
    deviceId,
    remoteHostPluginEngines,
    routes,
    selfDeviceId,
    hostLocations,
    localPluginEngines,
    devicePluginEngines,
    selectableDevices,
    providerShareDeviceName,
    pluginEngineDevices,
    remoteDisable,
  ]);
  const hasLocalPluginEnginesRef = useRef(false);
  hasLocalPluginEnginesRef.current = localPluginEngines.length > 0;
  const readPluginEngineCatalogues = useCallback(() => {
    if (deviceId) {
      refreshRemoteHostPluginEngines();
      readDevicePluginEngines();
      return;
    }
    if (hasLocalPluginEnginesRef.current) requestPluginEnginesRefresh();
    readDevicePluginEngines();
  }, [deviceId, refreshRemoteHostPluginEngines, readDevicePluginEngines]);

  const localGroups = !deviceId;
  const { config: localGroupsConfig } = useModelGroups(localGroups);
  const groupsAllowed = localGroups || (!!deviceId && !!hostModelGroups);
  const groupsConfig = localGroups ? localGroupsConfig : hostModelGroups ?? MODEL_GROUPS_DEFAULTS;

  const merge = (route: BotModelRoute, patch: Partial<BotModelRoute>): BotModelRoute => {
    const next = { ...route, ...patch };
    if ('modelGroup' in patch && !patch.modelGroup) delete next.modelGroup;
    return next;
  };
  const replace = (index: number, patch: Partial<BotModelRoute>) => {
    if (disabled) return;
    const editable = routes.length
      ? routes
      : [{ harness: 'pi' as const, model: '', providerId: null, effort: '', fastMode: false }];
    onChange(editable.map((route, at) => (at === index ? merge(route, patch) : route)));
  };
  const latest = useRef({ entryAt: (_index: number): BotModelRoute | undefined => undefined, replace });
  latest.current = {
    entryAt: (index) => routes[index],
    replace,
  };
  const pickSeq = useRef(0);
  const lastUnified = useRef<{ index: number; patch: Partial<BotModelRoute> } | null>(null);
  const pickGroup = async (index: number, selection: ModelGroupSelection) => {
    const seq = ++pickSeq.current;
    const group = groupsConfig.routes.find((route) => route.id === selection.id);
    const name = group?.name ?? '';
    const before = latest.current.entryAt(index);
    const chosenFrom = before?.model ?? '';
    const previousGroup = before?.modelGroup;
    const canUseGroupKind = (kind: 'cc' | 'codex' | 'pi' | 'acp'): boolean =>
      kind === 'acp' ? pluginEnginesAllowed : visibleVendors.includes(kind);
    if (!localGroups) {
      const source = chosenFrom ? undefined
        : group?.candidates.find((candidate) => !candidate.off && canUseGroupKind(candidate.agentKind));
      if (!chosenFrom && !source) {
        toast.warning(t('modelGroups.picker.chooseUnavailable', { name }));
        return;
      }
      replace(index, source ? {
        harness: harnessFor(source.agentKind),
        model: source.model,
        providerId: source.providerId,
        effort: group?.effort ?? '',
        fastMode: false,
        agentDeviceId: source.agentDeviceId ?? null,
        modelGroup: selection.id,
      } : { modelGroup: selection.id });
      return;
    }
    replace(index, { modelGroup: selection.id });
    const result = await previewModelGroup(selection);
    const entry = latest.current.entryAt(index);
    const stillChosen = entry ? entry.modelGroup === selection.id && entry.model === chosenFrom : !chosenFrom;
    if (seq !== pickSeq.current || !stillChosen) return;
    if (result?.outcome !== 'routed' || !canUseGroupKind(result.route.agentKind)) {
      toast.warning(t('modelGroups.picker.chooseUnavailable', { name }));
      latest.current.replace(index, { modelGroup: previousGroup });
      return;
    }
    const { route } = result;
    latest.current.replace(index, {
      harness: harnessFor(route.agentKind),
      model: route.model,
      providerId: route.providerId,
      effort: route.effort ?? '',
      fastMode: false,
      agentDeviceId: route.agentDeviceId ?? null,
      modelGroup: selection.id,
    });
  };
  const picker = (route: BotModelRoute, index: number, wrapperClassName = cn('flex-[1_1_200px]', MODEL_FIELD_MIN_WIDTH_CLASS)) => {
    const routeIsPluginEngine = route.harness === 'acp' && !!route.providerId;
    const showPluginEngines = pluginEnginesAllowed
      && (pluginEngineChoices.length > 0 || pluginEngineDevices.length > 0 || routeIsPluginEngine);
    const selectPluginModel = (selection: PluginEngineSelection, modelGroup?: string) => {
      replace(index, {
        harness: 'acp',
        ...(route.agentDeviceId || selection.deviceId ? { agentDeviceId: selection.deviceId ?? null } : {}),
        providerId: selection.providerId,
        model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        effort: selection.effort ?? '',
        fastMode: selection.fastMode ?? false,
        modelGroup,
      });
    };
    return (
      <div className={wrapperClassName}>
        <ModelRouteSelector
          purpose="task-config"
          disabled={disabled}
          deviceId={deviceId}
          agentDeviceId={routeIsPluginEngine ? undefined : route.agentDeviceId}
          sshRemote={remote && !deviceId}
          vendorKey={vendorFor(route.harness)}
          modelId={route.model}
          effort={route.effort}
          currentProviderId={routeIsPluginEngine ? null : route.providerId}
          checkSavedSource={!!route.model && !remote && !deviceId && !route.agentDeviceId && !routeIsPluginEngine && !route.modelGroup}
          agentIdentity={{ vendorKey: vendorFor(route.harness), state: 'current' }}
          triggerVariant="field"
          popoverSide="bottom"
          ariaContext={t('bots.modelChain.routeLabel', { index: index + 1 })}
          excludeSubscriptionDirect={remote && !deviceId}
          excludeChatBridgedCodex={remote && !deviceId}
          fastMode={routeIsPluginEngine ? false : route.fastMode}
          onModelChange={(model) => replace(index, { model, modelGroup: undefined })}
          onEffortChange={(effort) => replace(index, { effort })}
          onFastModeChange={(fastMode) => replace(index, { fastMode: routeIsPluginEngine ? false : fastMode })}
          onNavigateToProviders={remote || deviceId ? undefined : onNavigateToProviders}
          configurationEnabled
          unifiedPanel
          unifiedAgents={unifiedAgents}
          pluginEngines={showPluginEngines ? {
            engines: pluginEngineChoices,
            active: routeIsPluginEngine && route.model
              ? {
                  providerId: route.providerId!,
                  ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
                  modelId: route.model,
                  ...(isPluginEngineEffort(route.effort) ? { effort: route.effort } : {}),
                  ...(route.fastMode ? { fastMode: route.fastMode } : {}),
                }
              : null,
            speedConfigurable: true,
            readCatalogue: readPluginEngineCatalogues,
            onSelect: (selection) => selectPluginModel(selection),
            onSelectMerged: selectPluginModel,
          } : undefined}
          onUnifiedSelect={(selection) => {
            if (!visibleVendors.includes(selection.engine)) return false;
            const patch: Partial<BotModelRoute> = {
              harness: harnessFor(selection.engine),
              ...(route.agentDeviceId || selection.agentDevice ? { agentDeviceId: selection.agentDevice?.deviceId ?? null } : {}),
              providerId: selection.providerId,
              model: selection.modelId,
              effort: selection.effort ?? '',
              fastMode: selection.fast,
              modelGroup: undefined,
            };
            lastUnified.current = { index, patch };
            replace(index, patch);
            return true;
          }}
          {...(groupsAllowed ? {
            modelGroups: {
              config: groupsConfig,
              memberPinned: !!route.providerId && !route.modelGroup,
              active: route.modelGroup && groupsConfig.routes.some((item) => item.id === route.modelGroup)
                ? { type: 'route' as const, id: route.modelGroup }
                : null,
              onSelect: (selection: ModelGroupSelection) => { void pickGroup(index, selection); },
              ...(!remote ? {
                onAttach: (selection: ModelGroupSelection) => {
                  const last = lastUnified.current;
                  lastUnified.current = null;
                  if (last?.index !== index) return;
                  replace(index, { ...last.patch, modelGroup: selection.id });
                },
              } : {}),
              ...(localGroups ? { onManage: () => { window.location.hash = '#/settings?tab=model-groups'; } } : {}),
            },
          } : {})}
          unknownModelLabel={(model) => t('bots.modelUnavailable', { model })}
          unknownModelDescription={t('settings.auxiliaryModels.unavailable')}
        />
        {deviceId && !routeIsPluginEngine && !route.agentDeviceId && route.providerId
          ? (() => {
              const provider = catalog.providers.find((item) => item.id === route.providerId);
              return provider ? (
                <p className="mt-1 break-words px-2 text-12 text-[var(--text-secondary)]">
                  {providerAccountLabel(
                    providerDisplayName(provider, t),
                    provider.openAiAccount?.identity?.trim() ||
                      provider.subscriptionAccount?.identity?.trim(),
                    t,
                    provider.customName,
                  )}
                </p>
              ) : null;
            })()
          : null}
      </div>
    );
  };
  const primaryRoute =
    routes[0] ?? { harness: 'pi' as const, model: '', providerId: null, effort: '', fastMode: false };

  if (layout === 'settings' && settingsRows) {
    return (
      <div className="min-w-0" data-testid="bot-model-chain-editor" data-setting-id={settingId}>
        <SettingsRow
          className="cindy-segmented-row"
          title={settingsRows.primaryLead ? (
            <span className="flex min-w-0 items-center gap-2.5">
              <span className="flex shrink-0">{settingsRows.primaryLead}</span>
              <span className="min-w-0 [overflow-wrap:anywhere]">{settingsRows.primaryLabel}</span>
            </span>
          ) : settingsRows.primaryLabel}
          hint={settingsRows.primaryHint}
          trailing={
            <div className={cn('flex flex-[1_1_16rem] flex-wrap items-center gap-2', MODEL_FIELD_MIN_WIDTH_CLASS)}>
              {onRestoreDefault ? (
                <DefaultOverrideControls
                  isCustomized
                  showCustomizedBadge={!settingsRows.primaryLead && !settingsRows.hideCustomizedBadge}
                  disabled={disabled}
                  onReset={() => {
                    if (!disabled) onRestoreDefault();
                  }}
                />
              ) : null}
              {picker(primaryRoute, 0)}
            </div>
          }
        />
      </div>
    );
  }

  return (
    <div className="min-w-0" data-testid="bot-model-chain-editor" data-setting-id={settingId}>
      <div className="flex min-w-0 flex-wrap items-start gap-3">
        {label ? (
          <span className="shrink-0 pt-1 text-12 leading-5 text-[var(--text-secondary)]">{label}</span>
        ) : null}
        {picker(primaryRoute, 0)}
        {onRestoreDefault ? (
          <ResetGroupButton
            disabled={disabled}
            onClick={() => {
              if (!disabled) onRestoreDefault();
            }}
            label={t('bots.model.restoreDefault')}
          />
        ) : null}
      </div>
    </div>
  );
}
