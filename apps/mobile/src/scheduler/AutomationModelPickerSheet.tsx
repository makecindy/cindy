import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { MobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import { findCatalogModel } from '@cindy/model-providers/unified-selection';
import type { AgentKind } from '@cindy/model-providers/types';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useDeviceProviders } from '@/device-link/useDeviceProviders';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import {
  buildAgentCapabilitiesCacheKey,
  getCachedAgentCapabilities,
  subscribeAgentCapabilities,
} from '@/session/agentCapabilitiesCache';
import { loadMobileAgentCapabilities } from '@/session/loadMobileAgentCapabilities';
import type { MobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  resolveHostModelGroup,
  useHostModelGroupPickerOptions,
  useHostModelGroupsPayload,
} from '@/session/hostModelGroups';
import { ModelPickerSheet } from '@/session/ModelPickerSheet';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  findPluginEngine,
  isPluginEngineEffort,
  pluginEngineModelName,
  useControlledRemotePluginEngines,
  usePluginEngines,
} from '@/session/pluginEngines';
import { useRemoteAgentCatalogs } from '@/session/useRemoteAgentCatalogs';

export interface AutomationModelDisplayOverride {
  modelName?: string | null;
  routeName?: string | null;
}

export function automationDraftModelLabel(
  draft: MobileScheduleDraft,
  t: TFunction,
  display?: AutomationModelDisplayOverride | null,
): string {
  if (!draft.model && !draft.modelGroup) {
    return draft.targetSessionId ? t('models.unified.followTask') : t('models.unified.followDefault');
  }
  const effort = draft.effort
    ? t(`models.options.effortLevels.${draft.effort}`, { defaultValue: draft.effort })
    : '';
  const speed = draft.fastMode
    ? t(draft.fastMode === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode')
    : '';
  const modelBase =
    display?.modelName
    || (draft.model === PLUGIN_ENGINE_DEFAULT_MODEL ? t('models.pluginEngines.defaultModel') : draft.model);
  if (draft.modelGroup) {
    const routeTitle = display?.routeName || draft.modelGroup;
    const concrete = [modelBase, effort, speed].filter(Boolean).join(' · ');
    return concrete && concrete !== routeTitle ? `${routeTitle} (${concrete})` : routeTitle;
  }
  return [modelBase, effort, speed].filter(Boolean).join(' · ') || t('models.unified.followDefault');
}

export interface AutomationModelPickerSheetProps {
  visible: boolean;
  deviceId: string;
  deviceName?: string;
  draft: MobileScheduleDraft;
  onChange(patch: Partial<MobileScheduleDraft>, display?: AutomationModelDisplayOverride): void;
  onClose(): void;
  onClosed?(): void;
}

const ALL_AUTOMATION_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_FLAT_OPTIONS: readonly never[] = [];
const EMPTY_PERMISSION_OPTIONS: readonly never[] = [];
const NOOP = () => {};

export function AutomationModelPickerSheet({
  visible,
  deviceId,
  deviceName,
  draft,
  onChange,
  onClose,
  onClosed,
}: AutomationModelPickerSheetProps) {
  const { t } = useTranslation();
  const auth = useAuth();
  const link = useDeviceLink();
  const maker = useMobileMakerTransport(deviceId);
  const providers = useDeviceProviders(deviceId, visible, undefined, undefined, visible);
  const [capabilities, setCapabilities] = useState<MobileAgentCapabilities | null>(() =>
    deviceId ? getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, 'claude-code')) : null,
  );
  const remoteSupported = capabilities?.supportsScheduleAgentDeviceSelection === true;

  useEffect(() => {
    if (!visible || !deviceId) return;
    let cancelled = false;
    const cached = getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, 'claude-code'));
    if (cached) setCapabilities(cached);
    const unsubscribe = subscribeAgentCapabilities(deviceId, 'claude-code', (next) => {
      if (!cancelled && next) setCapabilities(next);
    });
    void loadMobileAgentCapabilities({
      deviceId,
      agentKind: 'claude-code',
      openLink: link.openLink,
      getCapabilities: () => maker.getCapabilities('claude-code'),
      isCurrent: () => !cancelled,
    })
      .then((result) => {
        if (!cancelled) setCapabilities(result);
      })
      .catch(() => {
        if (!cancelled && !cached) setCapabilities(null);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [deviceId, link.openLink, maker, visible]);

  const keepDeviceIds = useMemo(
    () => (draft.modelAgentDeviceId ? [draft.modelAgentDeviceId] : EMPTY_STRING_LIST),
    [draft.modelAgentDeviceId],
  );
  const remoteCatalogs = useRemoteAgentCatalogs({
    enabled: visible && remoteSupported,
    controlledDeviceId: deviceId,
    keepDeviceIds,
  });
  const pluginEngines = usePluginEngines(maker, deviceId, visible, visible, link.connectionEpoch);
  const remotePluginEngines = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: visible && remoteSupported,
    pushRefreshActive: visible,
    discoverAll: visible && remoteSupported,
    invoke: link.invoke,
    remoteCatalogs,
    keepDeviceIds,
    connectionEpoch: link.connectionEpoch,
  });
  const allPluginEngines = useMemo(
    () => (remoteSupported && remotePluginEngines.engines.length > 0
      ? [...pluginEngines.engines, ...remotePluginEngines.engines]
      : pluginEngines.engines),
    [pluginEngines.engines, remotePluginEngines.engines, remoteSupported],
  );
  const onPluginEnginesOpen = useCallback(() => {
    pluginEngines.refresh();
    if (remoteSupported) remotePluginEngines.refresh();
  }, [pluginEngines.refresh, remotePluginEngines.refresh, remoteSupported]);

  const hostModelGroupsPayload = useHostModelGroupsPayload(
    deviceId,
    maker,
    visible || Boolean(draft.modelGroup),
    link.connectionEpoch,
  );

  const clearRemoteDeviceId = draft.modelAgentDeviceId === undefined ? undefined : '';
  const preserveModelAgentKind = Boolean(draft.targetSessionId.trim() || draft.modelAgentKind);
  const selectScheduleModelGroup = async (
    id: string,
    overrides?: { effort?: string; fastMode?: boolean | 'ultrafast' },
  ): Promise<boolean> => {
    const resolved = await resolveHostModelGroup(
      maker,
      id,
      overrides ? { effort: overrides.effort || undefined, fastMode: overrides.fastMode } : undefined,
      remoteSupported ? undefined : { agentDeviceId: null },
    );
    if (!resolved || resolved.outcome !== 'routed') {
      Alert.alert(t('models.modelGroups.picker.chooseUnavailable', { name: resolved?.groupName ?? '' }));
      return false;
    }
    const { route } = resolved;
    const mappedAgent = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
    const routeName =
      hostModelGroupsPayload?.groups.find((g) => g.id === id)?.name
      ?? hostModelGroupsPayload?.expandedRoutes.find((r) => r.id === id)?.name
      ?? resolved.groupName
      ?? id;
    onChange(
      {
        ...(route.agentDeviceId && remoteSupported
          ? { modelAgentKind: mappedAgent, modelAgentDeviceId: route.agentDeviceId }
          : {
              modelAgentKind: preserveModelAgentKind ? mappedAgent : undefined,
              modelAgentDeviceId: clearRemoteDeviceId,
            }),
        agentKind: mappedAgent,
        model: mappedAgent === 'acp' ? (route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : route.model,
        providerId: route.providerId,
        effort: route.effort ?? overrides?.effort ?? '',
        fastMode: mappedAgent === 'acp' ? false : (route.fastMode ?? overrides?.fastMode ?? false),
        modelGroup: id,
      },
      { routeName, modelName: resolved.modelName },
    );
    return true;
  };

  const modelGroups = useHostModelGroupPickerOptions(
    hostModelGroupsPayload?.groups ?? null,
    draft.modelGroup ?? null,
    (id) => selectScheduleModelGroup(id),
    t,
    {
      sourceRoutesPayload: hostModelGroupsPayload,
      activeRouteId: draft.modelGroup ?? null,
      onPickMerged: (routeId, value) =>
        selectScheduleModelGroup(routeId, { effort: value.effort, fastMode: value.fast }),
    },
  );

  const draftIsPluginEngine = draft.agentKind === 'acp';
  const activePluginEngine = draftIsPluginEngine && draft.providerId
    ? {
        providerId: draft.providerId,
        ...(draft.modelAgentDeviceId ? { deviceId: draft.modelAgentDeviceId } : {}),
        modelId: draft.model || PLUGIN_ENGINE_DEFAULT_MODEL,
        ...(isPluginEngineEffort(draft.effort) ? { effort: draft.effort } : {}),
      }
    : null;

  const activeAgentKind = draft.agentKind === 'acp' ? 'claude-code' : draft.agentKind;

  return (
    <ModelPickerSheet
      visible={visible}
      onClose={onClose}
      onClosed={onClosed}
      testID="automations.form.modelSheet"
      agentKind={activeAgentKind}
      providers={providers.providers}
      providersReady={providers.ready}
      providersUnsupported={providers.unsupported}
      modelVisibilityOverrides={providers.modelVisibilityOverrides}
      flatOptions={EMPTY_FLAT_OPTIONS}
      capabilities={activeAgentKind === 'claude-code' ? capabilities : null}
      activeModelId={draftIsPluginEngine ? '' : draft.model}
      selectedProviderId={draftIsPluginEngine ? null : (draft.providerId || null)}
      selectedEffort={draftIsPluginEngine ? '' : draft.effort}
      selectedFastMode={draftIsPluginEngine ? false : draft.fastMode}
      loading={providers.loading && allPluginEngines.length === 0}
      disabled={false}
      hidePermissionTrigger
      activePermissionMode=""
      permissionOptions={EMPTY_PERMISSION_OPTIONS}
      onSelectPermissionMode={NOOP}
      onSelectFlatModel={NOOP}
      onSelectProviderRow={NOOP}
      keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      emptyHint={t('plugins.modelsUnavailable')}
      unified={{
        remote: remoteSupported
          ? {
              catalogs: remoteCatalogs,
              selectedDeviceId: draft.modelAgentDeviceId || null,
              hostDeviceId: deviceId,
              ...(deviceName ? { hostDeviceName: deviceName } : {}),
            }
          : undefined,
        catalogDeviceLabel: deviceName || null,
        fallbackOption: {
          title: draft.targetSessionId ? t('models.unified.followTask') : t('models.unified.followDefault'),
          selected: !draft.model && !draft.modelGroup,
          onSelect: () => {
            onChange(
              {
                ...(draft.agentKind === 'acp'
                  ? {
                      agentKind:
                        draft.boundAgent?.agentKind && draft.boundAgent.agentKind !== 'acp'
                          ? draft.boundAgent.agentKind
                          : 'claude-code',
                    }
                  : {}),
                model: '',
                providerId: '',
                effort: '',
                fastMode: false,
                modelGroup: null,
                modelAgentKind: undefined,
                modelAgentDeviceId: clearRemoteDeviceId,
              },
              { modelName: null, routeName: null },
            );
            return true;
          },
        },
        scope: JSON.stringify([auth.user?.id, deviceId, 'automation']),
        agents: ALL_AUTOMATION_AGENTS,
        ...(modelGroups ? { modelGroups } : {}),
        loadCapabilities: (kind, isOpen) => loadMobileAgentCapabilities({
          deviceId,
          isCurrent: isOpen,
          agentKind: kind,
          openLink: link.openLink,
          getCapabilities: (targetKind) => maker.getCapabilities(targetKind as typeof kind),
        }),
        ...(allPluginEngines.length > 0 || activePluginEngine
          ? {
              pluginEngines: {
                engines: allPluginEngines,
                active: activePluginEngine,
                onOpen: onPluginEnginesOpen,
                onSelect: async (selection) => {
                  const matched = findPluginEngine(
                    allPluginEngines,
                    selection.providerId,
                    selection.deviceId ?? null,
                  );
                  const modelId = selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL;
                  const modelLabel = [
                    matched?.name ?? t('models.pluginEngines.genericName'),
                    pluginEngineModelName(matched, modelId)
                      ?? (modelId === PLUGIN_ENGINE_DEFAULT_MODEL
                        ? t('models.pluginEngines.defaultModel')
                        : modelId),
                  ].filter(Boolean).join(' · ');
                  onChange(
                    {
                      agentKind: 'acp',
                      modelAgentKind: 'acp',
                      modelAgentDeviceId: selection.deviceId || clearRemoteDeviceId,
                      model: modelId,
                      providerId: selection.providerId,
                      effort: selection.effort || '',
                      fastMode: false,
                      modelGroup: null,
                    },
                    { modelName: modelLabel, routeName: null },
                  );
                  return true;
                },
              },
            }
          : {}),
        onSelect: async (value, source) => {
          const sourceProviders = source?.deviceId
            ? (remoteCatalogs.find((catalog) => catalog.deviceId === source.deviceId)?.providers ?? [])
            : providers.providers;
          const provider = sourceProviders.find((item) => item.id === value.providerId);
          const modelName = (provider && findCatalogModel(provider, value.modelId, value.agent)?.name) ?? value.modelId;
          onChange(
            {
              ...(source?.deviceId
                ? { modelAgentKind: value.agent, modelAgentDeviceId: source.deviceId }
                : {
                    modelAgentKind: preserveModelAgentKind ? value.agent : undefined,
                    modelAgentDeviceId: clearRemoteDeviceId,
                  }),
              agentKind: value.agent,
              model: value.modelId,
              providerId: value.providerId,
              effort: value.effort || '',
              fastMode: value.fast,
              modelGroup: null,
            },
            { modelName, routeName: null },
          );
          return true;
        },
      }}
    />
  );
}
