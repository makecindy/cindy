import { useCallback, useMemo, useRef } from 'react';
import type { AgentKind } from '@cindy/model-providers/types';
import type { ProviderView } from '@cindy/model-providers/registry';
import { normalizeCompanionModelRoute, type CompanionModelRoute } from '@cindy/maker-shared/model-route';
import { findCatalogModel } from '@cindy/model-providers/unified-selection';
import { buildMobileModelSections } from './providerModelSections';
import { mobileProviderAccountTitle } from './mobileModelRowPresentation';
import { useHostModelGroupsState } from './hostModelGroups';
import { iconSize, lineHeight } from '@/theme';
import { Pressable, StyleSheet, View } from 'react-native';
import { ChevronRight, Plus } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useDeviceProviders } from '@/device-link/useDeviceProviders';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { useAuth } from '@/auth/AuthContext';
import { spacing, typeScale, useTheme } from '@/theme';
import { fontWeight, iconStroke, lineHeight as lineHeights, typeScale as typeScales } from '@/theme/tokens';
import { NativeSwitch } from '@/platform/chrome/NativeSwitch';
import { ModelPickerSheet } from './ModelPickerSheet';
import { loadMobileAgentCapabilities } from './loadMobileAgentCapabilities';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  findPluginEngine,
  isPluginEngineEffort,
  pluginEngineModelName,
  useControlledRemotePluginEngines,
  usePluginEngines,
  type MobilePluginEngineSelection,
} from './pluginEngines';
import type { MobileModelConfiguration } from './unifiedMobileModels';
import type { CompanionModelGroup, ProfileValues } from './companionProfileData';
import type { TFunction } from 'i18next';
import { useRemoteAgentCatalogs } from './useRemoteAgentCatalogs';
export type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
function modelGroupHint(group: CompanionModelGroup, t: TFunction): string {
  return [t('models.modelGroups.sourceCount', { count: group.sources }), group.strategy ? t(`models.modelGroups.strategy.${group.strategy}`) : '',
    group.effort ? t(`models.options.effortLevels.${group.effort}`, { defaultValue: group.effort }) : '',
    group.note ? group.note.replace(/\s+/g, ' ').trim() : ''].filter(Boolean).join(' · ');
}
export function readCompanionModelChain(value: unknown): CompanionModelRoute[] {
  if (typeof value !== 'string') return [];
  try {
    const rows: unknown = JSON.parse(value);
    if (!Array.isArray(rows) || rows.length > 5 || rows.some(r => !r || !['claude', 'codex', 'pi', 'acp'].includes(r.harness) || typeof r.model !== 'string' || !r.model || !(typeof r.providerId === 'string' || r.providerId === null) || typeof r.effort !== 'string' || (typeof r.fastMode !== 'boolean' && r.fastMode !== 'ultrafast'))) return [];
    const normalized = rows.map(normalizeCompanionModelRoute);
    return normalized.every((row): row is CompanionModelRoute => row !== null) ? normalized : [];
  } catch { return []; }
}
export function CompanionModelChain({ deviceId, values, onChange, onPick, disabled, modelGroups, pushRefreshActive = true }: { deviceId: string; values: ProfileValues; onChange(values: ProfileValues): void; onPick(index: number): void; disabled: boolean; modelGroups?: CompanionModelGroup[]; pushRefreshActive?: boolean }) {
  const { t } = useTranslation(); const { colors } = useTheme();
  const catalog = useDeviceProviders(deviceId);
  const link = useDeviceLink();
  const maker = useMobileMakerTransport(deviceId);
  const providers = catalog.ready ? catalog.providers : [];
  const chain = readCompanionModelChain(values.modelChain);
  const remotePluginEngineDeviceIds = chain.flatMap(route => route.harness === 'acp' && route.agentDeviceId ? [route.agentDeviceId] : []);
  const routeCatalogs = useRemoteAgentCatalogs({ enabled: chain.some(route => !!route.agentDeviceId),
    controlledDeviceId: deviceId, keepDeviceIds: chain.flatMap(route => route.agentDeviceId ? [route.agentDeviceId] : []), keepOnly: true });
  const pluginEngines = usePluginEngines(
    maker,
    deviceId,
    chain.some(route => route.harness === 'acp' && !route.agentDeviceId),
    pushRefreshActive,
    link.connectionEpoch,
  );
  const remotePluginEngines = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: remotePluginEngineDeviceIds.length > 0,
    pushRefreshActive,
    invoke: link.invoke,
    remoteCatalogs: routeCatalogs,
    keepDeviceIds: remotePluginEngineDeviceIds,
    connectionEpoch: link.connectionEpoch,
  });
  const allPluginEngines = [...pluginEngines.engines, ...remotePluginEngines.engines];
  const { payload: hostModelGroupsPayload } = useHostModelGroupsState(
    deviceId,
    maker,
    chain.some(route => !!route.modelGroup && !modelGroups?.some(item => item.id === route.modelGroup)),
    link.connectionEpoch,
  );
  const following = values.followsDefault === true;
  const routeRow = (route: CompanionModelRoute) => {
    const remote = route.agentDeviceId ? routeCatalogs.find(item => item.deviceId === route.agentDeviceId) : undefined;
    const group = route.modelGroup ? modelGroups?.find(item => item.id === route.modelGroup) : undefined;
    const expandedRoute = !group && route.modelGroup
      ? hostModelGroupsPayload?.expandedRoutes.find(item => item.id === route.modelGroup)
      : undefined;
    const effort = route.effort ? t(`models.options.effortLevels.${route.effort}`, { defaultValue: route.effort }) : '';
    let title: string;
    let detail: string;
    if (group) {
      title = group.name;
      detail = modelGroupHint(group, t);
    } else if (expandedRoute) {
      title = expandedRoute.name;
      detail = [
        expandedRoute.parent.name,
        effort,
        route.fastMode ? t(route.fastMode === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode') : '',
      ].filter(Boolean).join(' · ');
    } else if (route.harness === 'acp') {
      const engine = findPluginEngine(allPluginEngines, route.providerId, route.agentDeviceId ?? null);
      title = pluginEngineModelName(engine, route.model)
        ?? (route.model === PLUGIN_ENGINE_DEFAULT_MODEL ? t('models.pluginEngines.defaultModel') : route.model);
      detail = [engine?.name ?? t('models.pluginEngines.genericName'), remote?.name ?? engine?.deviceName, effort].filter(Boolean).join(' · ');
    } else {
      const agent = route.harness === 'claude' ? 'claude-code' : route.harness;
      const routeProviders = route.agentDeviceId ? remote?.providers ?? [] : providers;
      const providerId = route.providerId ?? buildMobileModelSections({ providers: routeProviders, agentKind: agent,
        selectedModelId: route.model, selectedProviderId: null, existingSessionRoute: true,
        visibilityOverrides: route.agentDeviceId ? remote?.modelVisibilityOverrides : catalog.modelVisibilityOverrides }).activeSourceId;
      const provider = routeProviders.find(item => item.id === providerId);
      title = (provider && findCatalogModel(provider, route.model, agent)?.name) ?? route.model;
      detail = [provider ? mobileProviderAccountTitle(provider) : route.providerId, remote?.name,
        route.harness === 'claude' ? 'Claude Code' : route.harness === 'codex' ? 'Codex' : 'Pi',
        effort, route.fastMode ? t(route.fastMode === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode') : '']
        .filter(Boolean).join(' · ');
    }
    return <View style={styles.row}>
      <Pressable accessibilityRole="button" disabled={disabled || following} onPress={() => onPick(0)} style={[styles.row, { flex: 1 }]}>
        <View style={{ flex: 1 }}>
          <Text style={{ ...styles.title, color: colors.textPrimary }}>{title}</Text>
          <Text style={{ color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption }}>{detail}</Text>
        </View>
        <ChevronRight size={iconSize.lg} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
      </Pressable>
    </View>;
  };
  const addRow = !following ? <Pressable accessibilityRole="button" disabled={disabled} style={styles.row} onPress={() => onPick(0)}><Plus size={iconSize.action} color={colors.textPrimary} /><Text style={{ ...styles.title, color: colors.textPrimary }}>{t('devices.companionProfile.addModel')}</Text></Pressable> : null;
  return <View style={{ gap: spacing.sm }}>
    <View style={styles.row}><Text style={{ ...styles.title, color: colors.textPrimary, flex: 1 }}>{t('devices.companionProfile.modelFollowsDefault')}</Text><NativeSwitch accessibilityLabel={t('devices.companionProfile.modelFollowsDefault')} value={following} disabled={disabled} onValueChange={value => onChange({ ...values, followsDefault: value })} seedColor={colors.inputCaret} /></View>
    {chain.length ? routeRow(chain[0]) : addRow}
  </View>;
}
const ALL_COMPANION_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const EMPTY_PROVIDERS: readonly ProviderView[] = [];
const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_FLAT_OPTIONS: readonly never[] = [];
const EMPTY_PERMISSION_OPTIONS: readonly never[] = [];
const NOOP = () => {};

export function CompanionModelPicker({
  visible,
  deviceId,
  deviceName,
  route,
  followsDefault,
  defaultModelLabel,
  onFollowDefault,
  onClose,
  onClosed,
  onSelect,
  modelGroups,
  pushRefreshActive = true,
}: {
  visible: boolean;
  deviceId: string;
  deviceName?: string;
  route?: CompanionModelRoute;
  followsDefault?: boolean;
  defaultModelLabel?: string | null;
  onFollowDefault?: () => boolean | Promise<boolean>;
  onClose(): void;
  onClosed(): void;
  onSelect(route: CompanionModelRoute): boolean;
  modelGroups?: CompanionModelGroup[];
  pushRefreshActive?: boolean;
}) {
  const { user } = useAuth(); const { t } = useTranslation();
  const catalog = useDeviceProviders(deviceId, visible, undefined, undefined, visible);
  const link = useDeviceLink();
  const maker = useMobileMakerTransport(deviceId);
  const keepDeviceIds = useMemo(
    () => (route?.agentDeviceId ? [route.agentDeviceId] : EMPTY_STRING_LIST),
    [route?.agentDeviceId],
  );
  const remoteCatalogs = useRemoteAgentCatalogs({ enabled: visible, controlledDeviceId: deviceId,
    keepDeviceIds });
  const pluginEngines = usePluginEngines(maker, deviceId, visible, visible && pushRefreshActive, link.connectionEpoch);
  const pluginKeepDeviceIds = useMemo(
    () => (route?.harness === 'acp' && route.agentDeviceId ? [route.agentDeviceId] : EMPTY_STRING_LIST),
    [route?.harness, route?.agentDeviceId],
  );
  const remotePluginEngines = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: visible,
    pushRefreshActive: visible && pushRefreshActive,
    discoverAll: visible,
    refreshOnDiscoveryOpen: true,
    invoke: link.invoke,
    remoteCatalogs,
    keepDeviceIds: pluginKeepDeviceIds,
    connectionEpoch: link.connectionEpoch,
  });
  const allPluginEngines = useMemo(
    () => (remotePluginEngines.engines.length === 0
      ? pluginEngines.engines
      : [...pluginEngines.engines, ...remotePluginEngines.engines]),
    [pluginEngines.engines, remotePluginEngines.engines],
  );
  const { payload: hostModelGroupsPayload } = useHostModelGroupsState(deviceId, maker, visible, link.connectionEpoch);
  const lastSelectedRouteRef = useRef<CompanionModelRoute | null>(null);
  const agent = route?.harness === 'claude' ? 'claude-code' : route?.harness === 'codex' || route?.harness === 'pi' ? route.harness : 'pi';
  const activePluginEngine = useMemo(
    () => (route?.harness === 'acp' && route.providerId
      ? {
          providerId: route.providerId,
          ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
          modelId: route.model || PLUGIN_ENGINE_DEFAULT_MODEL,
          ...(isPluginEngineEffort(route.effort) ? { effort: route.effort } : {}),
        }
      : null),
    [route?.harness, route?.providerId, route?.agentDeviceId, route?.model, route?.effort],
  );
  const selectPluginEngine = useCallback((selection: MobilePluginEngineSelection) => {
    const sameModel = route?.harness === 'acp' && route.providerId === selection.providerId
      && (route.agentDeviceId ?? null) === (selection.deviceId ?? null)
      && route.model === (selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL);
    const next: CompanionModelRoute = {
      agentDeviceId: selection.deviceId ?? null,
      harness: 'acp',
      model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
      providerId: selection.providerId,
      effort: selection.effort ?? '',
      fastMode: sameModel ? route.fastMode : false,
    };
    lastSelectedRouteRef.current = next;
    return onSelect(next);
  }, [onSelect, route]);
  const select = useCallback(async (config: MobileModelConfiguration, source?: { deviceId: string | null }) => {
    const next: CompanionModelRoute = {
      agentDeviceId: source?.deviceId ?? null,
      harness: config.agent === 'claude-code' ? 'claude' : config.agent,
      model: config.modelId,
      providerId: config.providerId,
      effort: config.effort,
      fastMode: config.fast,
    };
    lastSelectedRouteRef.current = next;
    return onSelect(next);
  }, [onSelect]);
  const attachSourceRoute = useCallback((routeId: string | null) => {
    if (!routeId || !lastSelectedRouteRef.current) return;
    onSelect({ ...lastSelectedRouteRef.current, modelGroup: routeId });
  }, [onSelect]);
  const onPluginEnginesOpen = useCallback(() => {
    pluginEngines.refresh();
  }, [pluginEngines.refresh]);
  const loadCapabilities = useCallback((kind: AgentKind, isCurrent: () => boolean) => loadMobileAgentCapabilities({
    isCurrent,
    deviceId,
    agentKind: kind,
    openLink: link.openLink,
    getCapabilities: (targetKind) => maker.getCapabilities(targetKind as AgentKind),
  }), [deviceId, link.openLink, maker]);
  const selectGroup = useCallback((id: string) => {
    const group = modelGroups?.find(item => item.id === id);
    const base = route?.model && route.harness !== 'acp'
      ? route
      : group?.fallback
        ? { ...group.fallback, effort: group.effort ?? '', fastMode: false as const }
        : route?.model
          ? route
          : undefined;
    return !!group && !!base && onSelect({ ...base, modelGroup: group.id });
  }, [modelGroups, onSelect, route]);
  const groupRows = useMemo(
    () => (modelGroups ?? []).filter(group => !!route?.model || group.fallback)
      .map(group => ({ id: group.id, title: group.name, subtitle: modelGroupHint(group, t), selected: route?.modelGroup === group.id })),
    [modelGroups, route?.model, route?.modelGroup, t],
  );
  const hasSourceRoutes = (hostModelGroupsPayload?.sourceRoutes.length ?? 0) > 0;
  const scope = useMemo(() => JSON.stringify([user?.id, deviceId]), [user?.id, deviceId]);
  const unified = useMemo(() => ({
    remote: {
      catalogs: remoteCatalogs,
      selectedDeviceId: route?.agentDeviceId ?? null,
      hostDeviceId: deviceId,
      ...(deviceName ? { hostDeviceName: deviceName } : {}),
    },
    catalogDeviceLabel: deviceName || null,
    ...(onFollowDefault
      ? {
          fallbackOption: {
            title: t('models.unified.followDefault'),
            ...(defaultModelLabel ? { subtitle: t('models.unified.currentlyUsing', { model: defaultModelLabel }) } : {}),
            selected: Boolean(followsDefault),
            onSelect: () => onFollowDefault(),
          },
        }
      : {}),
    scope,
    agents: ALL_COMPANION_AGENTS,
    loadCapabilities,
    onSelect: select,
    ...(groupRows.length || hasSourceRoutes
      ? {
          modelGroups: {
            rows: groupRows,
            onSelect: selectGroup,
            ...(hasSourceRoutes ? { sourceRoutesPayload: hostModelGroupsPayload } : {}),
            activeRouteId: route?.modelGroup ?? null,
            onAttach: attachSourceRoute,
          },
        }
      : {}),
    ...(allPluginEngines.length || activePluginEngine
      ? {
          pluginEngines: {
            engines: allPluginEngines,
            active: activePluginEngine,
            onSelect: selectPluginEngine,
            onOpen: onPluginEnginesOpen,
          },
        }
      : {}),
  }), [
    remoteCatalogs, route?.agentDeviceId, deviceId, deviceName, onFollowDefault, t, defaultModelLabel, followsDefault,
    scope, loadCapabilities, select, groupRows, hasSourceRoutes, selectGroup,
    hostModelGroupsPayload, route?.modelGroup, attachSourceRoute, allPluginEngines,
    activePluginEngine, selectPluginEngine, onPluginEnginesOpen,
  ]);
  return <ModelPickerSheet visible={visible} onClose={onClose} onClosed={onClosed} providers={catalog.ready ? catalog.providers : EMPTY_PROVIDERS}
    modelVisibilityOverrides={catalog.modelVisibilityOverrides} providersReady={catalog.ready}
    flatOptions={EMPTY_FLAT_OPTIONS} agentKind={agent} capabilities={null} activeModelId={route?.harness === 'acp' ? '' : (route?.model ?? '')} selectedProviderId={route?.harness === 'acp' ? null : (route?.providerId ?? null)}
    selectedEffort={route?.harness === 'acp' ? '' : (route?.effort ?? '')} selectedFastMode={route?.harness === 'acp' ? false : (route?.fastMode ?? false)} existingSessionRoute
    disabled={
      !catalog.ready
      && allPluginEngines.length === 0
      && !remoteCatalogs.some((item) => item.providers.length > 0)
      && !onFollowDefault
      && groupRows.length === 0
    } loading={catalog.loading && allPluginEngines.length === 0} emptyHint={catalog.error ?? t('devices.companionProfile.modelsUnavailable')}
    unified={unified}
    onSelectFlatModel={NOOP} onSelectProviderRow={NOOP} permissionOptions={EMPTY_PERMISSION_OPTIONS} activePermissionMode="ask" onSelectPermissionMode={NOOP} hidePermissionTrigger keyboardAvoidingBehavior="padding" />;
}
const styles = StyleSheet.create({ row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  title: { fontSize: typeScales.body, lineHeight: lineHeights.body, fontWeight: fontWeight.medium } });
