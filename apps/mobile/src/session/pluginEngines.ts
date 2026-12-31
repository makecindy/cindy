import {
  GOOGLE_GEMINI_MARK_DATA_URL,
  isAntigravityEngine,
  normalizeAntigravityProviderName,
} from '@cindy/maker-shared/branding';
import {
  isScopedPeer,
  isSharedTaskPeer,
  type MobileBoundByokCatalog,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  providerShareFavoriteWireKey,
  type ProviderShareFavoriteSource,
} from '@cindy/device-link';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  clampPluginQuotaPercent,
  effectivePluginWindowMinutes,
  parsePluginQuotaWindowLabel,
  pickActivePluginEngineQuotaPool,
  pickPluginEngineQuotaPools,
  pickPluginEngineWeeklyQuota,
  pickPluginModelPickerWindow,
  type PluginEngineQuotaOverview,
  type PluginQuotaModelRef,
} from '@cindy/maker-shared/plugin-engine-quota';
import { quotaLevelFromRemaining, strongerQuotaLevel, type QuotaLevel } from '@cindy/maker-shared/quota-level';
import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { createPluginHarnessUsageReader, type GhostHarnessUsage } from '@cindy/plugin-protocol';

import type { MobileAgentCapabilities, MobileChoiceOption, MobileModelOption } from '@cindy/maker-shared/agent-capabilities';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import {
  coldStartRelayKey,
  getColdStartScope,
  getColdStartValue,
  putColdStartValue,
  subscribeColdStart,
} from './mobileColdStartCache';
import { retainCachedPluginEngineUsage } from './mobileModelQuotaCache';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import type { RemoteAgentCatalog } from './remoteAgentCatalogs';
import type { MobileModelFavorite } from './unifiedMobileModels';

import {
  PLUGIN_ENGINE_AGENT_KIND,
  PLUGIN_ENGINE_PROVIDER_PREFIX,
  isPluginEngineProviderId,
  isPluginEngineSessionKind,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineHostRoutedProviderId,
  pluginEngineKeyFromProviderId,
} from './pluginEngineIdentity';
export {
  PLUGIN_ENGINE_AGENT_KIND,
  PLUGIN_ENGINE_PROVIDER_PREFIX,
  isPluginEngineProviderId,
  isPluginEngineSessionKind,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineHostRoutedProviderId,
  pluginEngineKeyFromProviderId,
} from './pluginEngineIdentity';
import {
  PLUGIN_ENGINE_EFFORTS,
  type ControlledPluginEngineLocation,
  type MobilePluginEngine,
  type MobilePluginEngineModel,
  type PluginEngineEffort,
} from './coldStartProjectionTypes';
export {
  PLUGIN_ENGINE_EFFORTS,
  type ControlledPluginEngineLocation,
  type MobilePluginEngine,
  type MobilePluginEngineModel,
  type PluginEngineEffort,
} from './coldStartProjectionTypes';
export const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';

export interface MobilePluginEngineSwitchIntent {
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  providerId: string;
  model: string;
  effort?: string;
  agentDeviceId?: string | null;
}

export interface MobilePluginEngineSelection {
  providerId: string;
  modelId: string;
  effort?: PluginEngineEffort;
  deviceId?: string | null;
}

export function pluginEngineChoiceKey(choice: { providerId: string; deviceId?: string | null }): string {
  return choice.deviceId ? `${choice.deviceId}\n${choice.providerId}` : choice.providerId;
}

export function isSamePluginEngineChoice(
  a: { providerId: string; deviceId?: string | null } | null | undefined,
  b: { providerId: string; deviceId?: string | null } | null | undefined,
): boolean {
  return !!a && !!b && a.providerId === b.providerId && (a.deviceId ?? null) === (b.deviceId ?? null);
}

export function isPluginEngineOfferedRemotely(
  engine: Pick<MobilePluginEngine, 'availability' | 'remoteUse'>,
): boolean {
  return engine.remoteUse?.supported === true
    && engine.remoteUse.enabled === true
    && engine.availability.state !== 'unavailable';
}

export function pluginEngineFilterId(providerId: string, deviceId?: string | null): string {
  return deviceId ? `plugin-engine:${JSON.stringify([deviceId, providerId])}` : `plugin-engine:${providerId}`;
}

export function isPluginEngineFavoriteProviderId(providerId: unknown): boolean {
  if (typeof providerId !== 'string') return false;
  if (isPluginEngineProviderId(providerId)) return true;
  const agentDevice = parseAgentDeviceFavoriteSource(providerId);
  if (agentDevice && isPluginEngineProviderId(agentDevice.providerId)) return true;
  const share = parseProviderShareFavoriteSource(providerId);
  return !!share && isPluginEngineProviderId(share.providerId);
}

export function isPluginEngineEffort(value: unknown): value is PluginEngineEffort {
  return typeof value === 'string' && (PLUGIN_ENGINE_EFFORTS as readonly string[]).includes(value);
}

export function isPureHostRoutedPluginEngine(
  engine: Pick<MobilePluginEngine, 'hostModelRouting' | 'hostModelRoutingDeclared' | 'standaloneProvider' | 'hasAccounts' | 'models'>,
): boolean {
  if (engine.hasAccounts || engine.standaloneProvider) return false;
  if (engine.models.length > 0) return false;
  return Boolean(engine.hostModelRouting?.protocols.length || engine.hostModelRoutingDeclared);
}

export function isSupportedHostModelProxyProvider(
  providerId: string,
  provider?: { source?: string; auth?: { native?: string | null } } | null,
): boolean {
  if (provider) {
    if (provider.auth?.native === 'xai') return true;
    if (provider.source === 'user' && !provider.auth?.native) return true;
    return false;
  }
  return providerId === 'xai' || providerId.startsWith('xai-') || providerId.startsWith('xai~');
}

function outboundApiProtocols(api: string | null | undefined): readonly string[] {
  if (!api) return [];
  return api === 'openai-completions' ? ['openai-completions', 'openai-chat'] : [api];
}

export function matchingHostRoutedPluginHarnesses<
  T extends Pick<MobilePluginEngine, 'key' | 'availability' | 'hidden' | 'accountProviderOf' | 'hostModelRouting' | 'deviceId'>,
>(
  engines: readonly T[],
  entry: {
    providerId: string;
    capabilities: Partial<Record<string, { outboundApi?: string | null; nativeApi?: string | null }>>;
  },
  deviceId?: string | null,
  provider?: { source?: string; auth?: { native?: string | null } } | null,
): T[] {
  if (deviceId != null) return [];
  if (!isSupportedHostModelProxyProvider(entry.providerId, provider)) return [];
  const entryProtocols = new Set<string>();
  for (const cap of Object.values(entry.capabilities)) {
    for (const protocol of outboundApiProtocols(cap?.outboundApi)) {
      entryProtocols.add(protocol);
    }
  }
  if (entryProtocols.size === 0) return [];
  const isXaiSubscription = provider
    ? provider.auth?.native === 'xai'
    : entry.providerId === 'xai' || entry.providerId.startsWith('xai-') || entry.providerId.startsWith('xai~');
  return engines.filter((engine) => {
    if (!engine.hostModelRouting?.protocols.length) return false;
    if (engine.deviceId) return false;
    if (engine.accountProviderOf || engine.key.includes('~')) return false;
    if (!isPluginEngineSelectable(engine) || engine.hidden === true) return false;
    const allowedProviders = engine.hostModelRouting.providers;
    if (allowedProviders?.length) {
      const providerMatches = allowedProviders.some((slug) =>
        entry.providerId === slug || (slug === 'xai' && isXaiSubscription));
      if (!providerMatches) return false;
    }
    return engine.hostModelRouting.protocols.some((protocol) => entryProtocols.has(protocol));
  });
}

export function resolveHostRoutedPluginHarnessModelId(
  engine: Pick<MobilePluginEngine, 'hostModelRouting'>,
  entry: {
    modelId: string;
    capabilities: Partial<Record<string, { outboundApi?: string | null; wireModelId?: string | null }>>;
  },
  preferredAgent?: string | null,
  fallbackModelId?: string | null,
): string {
  const supported = engine.hostModelRouting?.protocols;
  if (!supported?.length) return fallbackModelId ?? entry.modelId;
  const supportedSet = new Set<string>(supported);
  const matches = (cap: { outboundApi?: string | null; wireModelId?: string | null } | undefined): boolean =>
    Boolean(cap && outboundApiProtocols(cap.outboundApi).some((protocol) => supportedSet.has(protocol)));
  if (preferredAgent && matches(entry.capabilities[preferredAgent])) {
    return entry.capabilities[preferredAgent]?.wireModelId ?? fallbackModelId ?? entry.modelId;
  }
  for (const agent of ['codex', 'pi', 'claude-code']) {
    const cap = entry.capabilities[agent];
    if (matches(cap)) return cap?.wireModelId ?? entry.modelId;
  }
  for (const cap of Object.values(entry.capabilities)) {
    if (matches(cap)) return cap?.wireModelId ?? entry.modelId;
  }
  return fallbackModelId ?? entry.modelId;
}

const MAX_ENGINES = 32;
const MAX_MODELS = 200;
const MAX_PERMISSION_MODES = 16;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function normalizeModel(raw: unknown): MobilePluginEngineModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const { id } = item;
  if (typeof id !== 'string' || id.length > 256 || !id.trim()) return null;
  const efforts = Array.isArray(item.efforts)
    ? PLUGIN_ENGINE_EFFORTS.filter((effort) => (item.efforts as unknown[]).includes(effort))
    : [];
  const defaultEffort = isPluginEngineEffort(item.defaultEffort) && efforts.includes(item.defaultEffort)
    ? item.defaultEffort
    : undefined;
  const description = text(item.description, 200);
  return {
    id,
    displayName: text(item.displayName, 200) ?? id.slice(0, 200),
    ...(description ? { description } : {}),
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

export function normalizePluginEngines(raw: unknown): MobilePluginEngine[] {
  if (!Array.isArray(raw)) return [];
  const engines: MobilePluginEngine[] = [];
  for (const value of raw.slice(0, MAX_ENGINES)) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    const providerId = typeof item.providerId === 'string' ? item.providerId : '';
    const name = text(item.name, 64);
    if (!isPluginEngineProviderId(providerId) || !name) continue;
    if (engines.some((engine) => engine.providerId === providerId)) continue;
    const availability = item.availability && typeof item.availability === 'object'
      ? item.availability as Record<string, unknown>
      : {};
    const state = availability.state === 'available' || availability.state === 'unavailable'
      ? availability.state
      : 'unknown';
    const message = text(availability.message, 200);
    const models = Array.isArray(item.models)
      ? item.models.slice(0, MAX_MODELS).map(normalizeModel).filter((model): model is MobilePluginEngineModel => !!model)
      : [];
    const permissionModes = Array.isArray(item.permissionModes)
      ? item.permissionModes.slice(0, MAX_PERMISSION_MODES).flatMap((mode) => {
          if (!mode || typeof mode !== 'object') return [];
          const id = text((mode as Record<string, unknown>).id, 64);
          if (!id) return [];
          return [{ id, displayName: text((mode as Record<string, unknown>).displayName, 64) ?? id }];
        })
      : [];
    const fallbackModes = [
      { id: 'ask', displayName: 'Default permissions' },
      { id: 'auto', displayName: 'Auto-review' },
      { id: 'bypassPermissions', displayName: 'Full access' },
    ];
    const modes = permissionModes.length ? permissionModes : fallbackModes;
    const requestedDefault = text(item.defaultPermissionMode, 64);
    const ghostId = typeof item.ghostId === 'string' ? item.ghostId : undefined;
    const isAntigravity = isAntigravityEngine({ ghostId, providerId, name, harnessBrand: item.harnessBrand });
    const displayName = isAntigravity ? normalizeAntigravityProviderName(name) : name;
    const iconDataUrl = isAntigravity
      ? GOOGLE_GEMINI_MARK_DATA_URL
      : typeof item.iconDataUrl === 'string' && item.iconDataUrl.startsWith('data:image/')
      ? item.iconDataUrl
      : undefined;
    const description = text(item.description, 200);
    const rawRemoteUse = item.remoteUse && typeof item.remoteUse === 'object' && !Array.isArray(item.remoteUse)
      ? item.remoteUse as Record<string, unknown>
      : null;
    const remoteUse = rawRemoteUse
      ? {
          supported: rawRemoteUse.supported === true,
          enabled: rawRemoteUse.enabled === true,
          ...(typeof rawRemoteUse.shareSupported === 'boolean'
            ? { shareSupported: rawRemoteUse.shareSupported }
            : {}),
        }
      : undefined;
    const rawRouting = item.hostModelRouting && typeof item.hostModelRouting === 'object' && !Array.isArray(item.hostModelRouting)
      ? item.hostModelRouting as Record<string, unknown>
      : null;
    const validProtocols = Array.isArray(rawRouting?.protocols)
      ? rawRouting.protocols.filter((p): p is 'openai-responses' | 'openai-chat' | 'anthropic-messages' | 'google-generative-ai' =>
          p === 'openai-responses' || p === 'openai-chat' || p === 'anthropic-messages' || p === 'google-generative-ai')
      : [];
    const validProviders = Array.isArray(rawRouting?.providers)
      ? rawRouting.providers.filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(s))
      : undefined;
    const hostModelRouting = validProtocols.length > 0
      ? { protocols: validProtocols, ...(validProviders?.length ? { providers: validProviders } : {}) }
      : undefined;
    const hasAccounts = Boolean(item.accounts && typeof item.accounts === 'object');
    const standaloneProvider = item.standaloneProvider === true || (Array.isArray(item.disabledModels) && item.disabledModels.length > 0);
    const accountProviderOf = text(item.accountProviderOf, 128);
    engines.push({
      key: providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length),
      ...(item.reportsUsage === true ? { reportsUsage: true as const } : {}),
      providerId,
      ...(ghostId ? { ghostId } : {}),
      name: displayName,
      ...(isAntigravity ? { harnessBrand: 'antigravity' as const } : {}),
      ...(description ? { description } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      availability: { state, ...(message ? { message } : {}) },
      ...(item.hidden === true ? { hidden: true as const } : {}),
      ...(item.defaultModelAllowed === false ? { defaultModelAllowed: false as const } : {}),
      ...(remoteUse ? { remoteUse } : {}),
      ...(accountProviderOf ? { accountProviderOf } : {}),
      ...(hostModelRouting ? { hostModelRouting } : {}),
      ...(item.hostModelRoutingDeclared === true ? { hostModelRoutingDeclared: true as const } : {}),
      ...(standaloneProvider ? { standaloneProvider: true as const } : {}),
      ...(hasAccounts ? { hasAccounts: true as const } : {}),
      models,
      permissionModes: modes,
      defaultPermissionMode: requestedDefault && modes.some((mode) => mode.id === requestedDefault)
        ? requestedDefault
        : modes[0]!.id,
    });
  }
  return engines;
}

export function isBoundByokRoute(providerId: string | null | undefined): boolean {
  return pluginEngineHostProviderIdFromProviderId(providerId)?.startsWith('byok-') === true;
}

export function boundByokPickerEngines(
  deviceId: string | null | undefined,
  catalog: MobileBoundByokCatalog | undefined,
): MobilePluginEngine[] {
  if (!deviceId || isScopedPeer(deviceId) || catalog?.version !== 1 || !Array.isArray(catalog.routes)) return [];
  const groups = new Map<string, MobilePluginEngine>();
  for (const row of catalog.routes) {
    if (!row || typeof row.routeProviderId !== 'string' || typeof row.providerId !== 'string'
      || !isBoundByokRoute(row.routeProviderId) || pluginEngineHostProviderIdFromProviderId(row.routeProviderId) !== row.providerId
      || row.modelId === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
    const model = normalizeModel({ ...row, id: row.modelId, displayName: row.modelName });
    if (!model) continue;
    const group = groups.get(row.routeProviderId);
    if (group) {
      if (!group.models.some((candidate) => candidate.id === model.id)) group.models.push(model);
      continue;
    }
    const [engine] = normalizePluginEngines([{
      providerId: row.routeProviderId,
      name: row.engineName,
      availability: { state: 'available' },
      defaultModelAllowed: false,
      permissionModes: row.permissionModes,
      defaultPermissionMode: row.defaultPermissionMode,
    }]);
    if (!engine) continue;
    groups.set(row.routeProviderId, {
      ...engine,
      models: [model],
      boundByok: { pluginOwnLogin: row.pluginOwnLogin === true },
    });
  }
  return [...groups.values()];
}

export function isBoundByokSelectionAvailable(
  engine: MobilePluginEngine | null | undefined,
  modelId: string,
  effort: string | null | undefined,
): boolean {
  const model = engine?.boundByok ? engine.models.find((candidate) => candidate.id === modelId) : undefined;
  return !!model && (!effort || (isPluginEngineEffort(effort) && model.efforts.includes(effort)));
}

export function findPluginEngine(
  engines: readonly MobilePluginEngine[],
  providerId: string | null | undefined,
  deviceId?: string | null,
): MobilePluginEngine | null {
  if (!providerId) return null;
  if (isBoundByokRoute(providerId)) {
    return deviceId ? null : engines.find((engine) =>
      engine.providerId === providerId && engine.boundByok && !engine.deviceId) ?? null;
  }
  const hostRoutedKey = pluginEngineHostProviderIdFromProviderId(providerId)
    ? pluginEngineKeyFromProviderId(providerId)
    : null;
  if (deviceId !== undefined) {
    return engines.find((engine) => isSamePluginEngineChoice(engine, { providerId, deviceId }))
      ?? (hostRoutedKey && !deviceId
        ? engines.find((engine) => !engine.deviceId && engine.key === hostRoutedKey) ?? null
        : null);
  }
  return engines.find((engine) => engine.providerId === providerId && !engine.deviceId)
    ?? (hostRoutedKey ? engines.find((engine) => !engine.deviceId && engine.key === hostRoutedKey) : undefined)
    ?? engines.find((engine) => engine.providerId === providerId)
    ?? null;
}

export function isPluginEngineSelectable(engine: Pick<MobilePluginEngine, 'availability'>): boolean {
  return engine.availability.state !== 'unavailable';
}

export function pluginEngineModelRows(
  engine: Pick<MobilePluginEngine, 'models' | 'defaultModelAllowed'>,
  activeModelId?: string | null,
): (MobilePluginEngineModel & { isDefault: boolean })[] {
  const models = engine.models.map((model) => ({ ...model, isDefault: false }));
  if (engine.defaultModelAllowed === false) return models;
  const defaultRow = { id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: '', efforts: [], isDefault: true };
  if (models.length === 0) return [defaultRow];
  return activeModelId === PLUGIN_ENGINE_DEFAULT_MODEL ? [defaultRow, ...models] : models;
}

export function resolveNewSessionPluginEngineSelection(
  engines: readonly MobilePluginEngine[],
  selection: MobilePluginEngineSelection,
  permissionMode: string | null,
) {
  const engine = findPluginEngine(engines, selection.providerId, selection.deviceId ?? null);
  if (!engine || !isPluginEngineSelectable(engine)) return null;
  if (isBoundByokRoute(selection.providerId) && !isBoundByokSelectionAvailable(engine, selection.modelId, selection.effort)) return null;
  const hostRouted = !engine.boundByok && pluginEngineHostProviderIdFromProviderId(selection.providerId) !== null;
  if (hostRouted && (!engine.hostModelRouting || !selection.modelId || selection.modelId === PLUGIN_ENGINE_DEFAULT_MODEL)) return null;
  const modelId = hostRouted || pluginEngineModelRows(engine, selection.modelId).some((row) => row.id === selection.modelId)
    ? selection.modelId
    : PLUGIN_ENGINE_DEFAULT_MODEL;
  return {
    engine,
    providerId: hostRouted ? selection.providerId : engine.providerId,
    modelId,
    effort: hostRouted
      ? (isPluginEngineEffort(selection.effort) ? selection.effort : null)
      : resolvePluginEngineEffort(engine, modelId, selection.effort),
    permissionMode: pluginEnginePermissionMode(permissionMode, engine),
  };
}

export function resolvePluginEngineEffort(
  engine: Pick<MobilePluginEngine, 'models'> | null | undefined,
  modelId: string | null | undefined,
  requested: unknown,
): PluginEngineEffort | null {
  const model = engine?.models.find((item) => item.id === modelId);
  const offered = model?.efforts ?? [];
  if (isPluginEngineEffort(requested) && offered.includes(requested)) return requested;
  return model?.defaultEffort && offered.includes(model.defaultEffort) ? model.defaultEffort : null;
}

export function pluginEnginePermissionMode(
  mode: string | null | undefined,
  engine: Pick<MobilePluginEngine, 'permissionModes' | 'defaultPermissionMode'> | null | undefined,
): string {
  if (engine) {
    return resolvePermissionModeForOptions(
      mode,
      engine.permissionModes.map((option) => option.id),
      engine.defaultPermissionMode,
    );
  }
  return mode === 'bypassPermissions' ? 'bypassPermissions' : 'ask';
}

export function pluginEngineModelName(
  engine: Pick<MobilePluginEngine, 'models'> | null | undefined,
  modelId: string | null | undefined,
): string | undefined {
  if (!engine || !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return undefined;
  return engine.models.find((model) => model.id === modelId)?.displayName;
}

export function pluginEngineCreateSessionFields(
  engine: MobilePluginEngine,
  selection: { modelId: string; effort?: string | null; permissionMode?: string | null },
): { agentKind: typeof PLUGIN_ENGINE_AGENT_KIND; providerId: string; model: string; effort: string; permissionMode: string; fastMode: false; agentDeviceId?: string } {
  const model = selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL;
  return {
    agentKind: PLUGIN_ENGINE_AGENT_KIND,
    providerId: engine.providerId,
    model,
    effort: resolvePluginEngineEffort(engine, model, selection.effort) ?? '',
    permissionMode: pluginEnginePermissionMode(selection.permissionMode, engine),
    fastMode: false,
    ...(engine.deviceId ? { agentDeviceId: engine.deviceId } : {}),
  };
}

export function pluginEngineSessionCapabilities(
  host: MobileAgentCapabilities | null,
  engine: MobilePluginEngine | null,
  labels: { defaultModel: string; effort(id: PluginEngineEffort): string },
): MobileAgentCapabilities {
  const rows = engine ? pluginEngineModelRows(engine) : [{
    id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: '', efforts: [] as PluginEngineEffort[], isDefault: true,
  }];
  const availableModels: MobileModelOption[] = rows.map((row) => ({
    id: row.id,
    label: row.isDefault ? labels.defaultModel : row.displayName,
    ...(row.description ? { description: row.description } : {}),
    efforts: [...row.efforts],
    effortDisplayNames: Object.fromEntries(row.efforts.map((effort) => [effort, labels.effort(effort)])),
    defaultEffort: row.defaultEffort ?? null,
    supportsFastMode: false,
  }));
  const effortLevels: MobileChoiceOption[] = PLUGIN_ENGINE_EFFORTS
    .filter((effort) => rows.some((row) => row.efforts.includes(effort)))
    .map((effort) => ({ id: effort, label: labels.effort(effort) }));
  const permissionModes: MobileChoiceOption[] = (engine?.permissionModes ?? [
    { id: 'ask', displayName: 'Default permissions' },
    { id: 'bypassPermissions', displayName: 'Full access' },
  ]).map((mode) => ({ id: mode.id, label: mode.displayName }));
  return {
    ...(host ?? {}),
    availableModels,
    effortLevels,
    permissionModes,
    hasFastMode: false,
    planModeSupported: engine?.permissionModes.some((mode) => mode.id === 'plan') === true,
  };
}

export function normalizePluginEngineSwitchIntent(value: unknown): MobilePluginEngineSwitchIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.targetAgentKind !== PLUGIN_ENGINE_AGENT_KIND) return null;
  if (!isPluginEngineProviderId(item.providerId)) return null;
  if (typeof item.model !== 'string' || item.model.length === 0) return null;
  const agentDeviceId = item.agentDeviceId;
  if (agentDeviceId != null && (typeof agentDeviceId !== 'string' || agentDeviceId.length === 0)) return null;
  return {
    providerId: item.providerId,
    model: item.model,
    ...(item.preparation === 'preparing' || item.preparation === 'failed' ? { preparation: item.preparation } : {}),
    ...(typeof item.preparationError === 'string' ? { preparationError: item.preparationError.slice(0, 4000) } : {}),
    ...(typeof item.effort === 'string' && item.effort ? { effort: item.effort } : {}),
    ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
  };
}

export function isPluginEngineSwitchSourceAllowed(source: string | null | undefined): boolean {
  return source !== 'review';
}

export function pluginEngineExecutionDeviceId(
  currentDeviceId: string | null | undefined,
  intent: MobilePluginEngineSwitchIntent | null,
): string | null {
  return intent?.agentDeviceId === undefined ? currentDeviceId ?? null : intent.agentDeviceId;
}

export interface UnifiedMobilePluginEngineRow {
  key: string;
  providerId: string;
  deviceId?: string;
  remoteDevice?: { deviceId: string; name: string };
  modelId: string;
  title: string;
  subtitle?: string;
  quotaLabel?: string;
  engineName?: string;
  notice?: string;
  iconDataUrl?: string;
  routed?: boolean;
  effort: PluginEngineEffort | null;
  efforts: PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
  effortLabel: string;
  selected: boolean;
  disabled: boolean;
  favorite?: MobileModelFavorite;
}

export interface UnifiedMobilePluginEngineQuotaGroup {
  id: string;
  label: string;
  remaining: number;
  level: QuotaLevel;
  reset: string | null;
  summary: string;
  statusText?: string;
  accessibilityLabel: string;
}

export interface UnifiedMobilePluginEngineQuota {
  summary: string;
  statusText?: string;
  sourceLabel?: string;
  remaining?: number;
  cycleRemaining?: number;
  level: QuotaLevel;
  accessibilityLabel: string;
  expiringLeft?: number;
  resetSoon?: boolean;
  reset?: { remaining: number; time: string; level: 'normal' | 'warn' | 'crit' };
  resetParts?: string[];
  resetDescription?: string;
  isMultiGroup?: boolean;
  groups?: UnifiedMobilePluginEngineQuotaGroup[];
}

export interface UnifiedMobilePluginEngineGroup {
  key: string;
  providerId: string;
  deviceId?: string;
  choiceKey: string;
  title: string;
  quota?: UnifiedMobilePluginEngineQuota;
  rows: UnifiedMobilePluginEngineRow[];
}

export interface PluginEnginePickerQuotaLabels {
  formatRemaining?: (percent: number) => string;
  formatResetIn?: (duration: string) => string;
  resetSoonLabel?: string;
  exhaustedLabel?: string;
  fallbackWindowLabel?: (windowMinutes: number | null, rawLabel: string) => string;
}

export interface PluginEnginePickerQuotaFocus {
  models?: readonly PluginQuotaModelRef[];
  activeModelId?: string | null;
}

function extractPluginWindowPeriod(rawLabel: string): string {
  const parsed = parsePluginQuotaWindowLabel(rawLabel);
  if (parsed.periodText) return parsed.periodText;
  const trimmed = rawLabel.trim();
  const separator = trimmed.lastIndexOf(' · ');
  return separator >= 0 ? trimmed.slice(separator + 3).trim() : trimmed;
}

function formatMobileExhaustedStatus(
  overview: PluginEngineQuotaOverview,
  now: number,
  countdown: (resetsAtSeconds: number, now: number, windowMinutes?: number | null) => string | null,
  labels?: PluginEnginePickerQuotaLabels,
): string | null {
  if (!overview.limited) return null;
  const exhaustedWindow = overview.exhaustedWindow;
  const windowMinutes = exhaustedWindow ? effectivePluginWindowMinutes(exhaustedWindow) : null;
  const rawPeriod = exhaustedWindow ? extractPluginWindowPeriod(exhaustedWindow.label) : '';
  const windowLabel = exhaustedWindow
    ? labels?.fallbackWindowLabel
      ? labels.fallbackWindowLabel(windowMinutes, rawPeriod)
      : rawPeriod
    : null;
  const resetDuration =
    overview.recoveryResetsAt !== null
      ? countdown(overview.recoveryResetsAt / 1000, now, windowMinutes)
      : null;
  const resetText = resetDuration
    ? labels?.formatResetIn
      ? labels.formatResetIn(resetDuration)
      : resetDuration
    : null;
  const exhaustedText = labels?.exhaustedLabel ?? '0%';
  return [windowLabel, exhaustedText, resetText].filter(Boolean).join(' · ');
}

export function formatPluginEnginePickerQuota(
  usage: GhostHarnessUsage | null | undefined,
  now: number,
  language: string,
  countdown: (resetsAtSeconds: number, now: number, windowMinutes?: number | null) => string | null,
  labels?: PluginEnginePickerQuotaLabels,
  focus?: PluginEnginePickerQuotaFocus,
): UnifiedMobilePluginEngineQuota | undefined {
  if (!usage) return undefined;
  const formatPercent = labels?.formatRemaining ?? ((percent: number) => `${percent}%`);
  const allPools = pickPluginEngineQuotaPools(usage, now);
  if (allPools) {
    let pools = allPools;
    if (focus) {
      const focused = pickActivePluginEngineQuotaPool(
        usage,
        allPools,
        focus.models,
        focus.activeModelId,
        now,
      );
      if (!focused) return undefined;
      pools = [focused];
    }
    const groups: UnifiedMobilePluginEngineQuotaGroup[] = pools.map((pool) => {
      const exhaustedStatus = formatMobileExhaustedStatus(pool.overview, now, countdown, labels);
      const resetsAt = pool.overview.primary?.resetsAt;
      const reset = typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0
        ? countdown(resetsAt / 1000, now, pool.overview.primaryWindowMinutes)
        : null;
      const summary = exhaustedStatus ?? [`${pool.remaining}%`, reset].filter(Boolean).join(' · ');
      return {
        id: pool.id,
        label: pool.label,
        remaining: pool.remaining,
        level: pool.level,
        reset,
        summary,
        ...(exhaustedStatus ? { statusText: exhaustedStatus } : {}),
        accessibilityLabel: exhaustedStatus
          ? [pool.label, exhaustedStatus].filter(Boolean).join(' · ')
          : [pool.label, formatPercent(pool.remaining), reset].filter(Boolean).join(' · '),
      };
    });
    const availablePools = pools.filter((pool) => !pool.overview.limited);
    const allPoolsLimited = availablePools.length === 0;
    const barPools = allPoolsLimited ? pools : availablePools;
    const minBarRemaining = Math.min(...barPools.map((pool) => pool.remaining));
    const allShortBlockedWithCycle = allPoolsLimited
      && minBarRemaining > 0
      && barPools.every((pool) => pool.overview.shortWindow !== null && pool.overview.shortWindow.remainingPercent <= 0);
    const summary = groups
      .map((group) => (group.statusText ? `${group.label} · ${group.statusText}` : `${group.label} ${group.remaining}%`))
      .join(' · ');
    return {
      summary,
      sourceLabel: groups
        .map((group) => (group.statusText ? `${group.label} · ${group.statusText}` : `${group.label} ${formatPercent(group.remaining)}`))
        .join(' · '),
      remaining: allShortBlockedWithCycle ? 0 : minBarRemaining,
      ...(allShortBlockedWithCycle ? { cycleRemaining: minBarRemaining } : {}),
      level: strongerQuotaLevel(...groups.map((group) => group.level)),
      accessibilityLabel: groups.map((group) => group.accessibilityLabel).join(' · '),
      isMultiGroup: true,
      groups,
    };
  }
  const overview = pickPluginEngineWeeklyQuota(usage, now);
  if (overview.primary) {
    const primary = overview.primary;
    const remaining = Math.round(clampPluginQuotaPercent(primary.remainingPercent));
    const exhaustedStatus = formatMobileExhaustedStatus(overview, now, countdown, labels);
    if (exhaustedStatus) {
      const shortBlockedWithCycle = overview.shortWindow !== null
        && overview.shortWindow.remainingPercent <= 0
        && remaining > 0;
      return {
        summary: exhaustedStatus,
        statusText: exhaustedStatus,
        sourceLabel: exhaustedStatus,
        remaining: shortBlockedWithCycle ? 0 : remaining,
        ...(shortBlockedWithCycle ? { cycleRemaining: remaining } : {}),
        level: 'normal',
        accessibilityLabel: exhaustedStatus,
      };
    }
    const resetsAtSec =
      typeof primary.resetsAt === 'number' && Number.isFinite(primary.resetsAt) && primary.resetsAt > 0
        ? primary.resetsAt / 1000
        : null;
    const resetText = resetsAtSec !== null ? countdown(resetsAtSec, now, overview.primaryWindowMinutes) : null;
    const subOverview = subscriptionQuotaOverview(
      [{ remaining, resetsAt: resetsAtSec }],
      now,
    );
    const formatRemaining = labels?.formatRemaining ?? ((percent: number) => `${percent}%`);
    const fallbackLabel = labels?.fallbackWindowLabel
      ? labels.fallbackWindowLabel(overview.primaryWindowMinutes, primary.label)
      : primary.label;
    const sourceLabel = [resetText ?? fallbackLabel, formatRemaining(remaining)]
      .filter(Boolean)
      .join(' · ');
    const resetParts = labels?.formatResetIn
      ? labels.formatResetIn('{time}').split('{time}')
      : undefined;
    const resetDescription =
      subOverview.reset && resetText
        ? [
            labels?.formatResetIn ? labels.formatResetIn(resetText) : resetText,
            formatRemaining(subOverview.reset.remaining),
          ].join(' · ')
        : undefined;
    return {
      summary: `${remaining}%`,
      sourceLabel,
      remaining,
      level: remaining <= 0 ? 'normal' : quotaLevelFromRemaining(remaining),
      ...(subOverview.resetSoonCount > 0 ? { resetSoon: true } : {}),
      ...(subOverview.reset ? { reset: subOverview.reset } : {}),
      ...(resetParts ? { resetParts } : {}),
      ...(resetDescription ? { resetDescription } : {}),
      accessibilityLabel: [
        primary.label,
        formatRemaining(remaining),
        subOverview.resetSoonCount > 0 ? labels?.resetSoonLabel : null,
        resetText ? (labels?.formatResetIn ? labels.formatResetIn(resetText) : resetText) : null,
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }
  const balance = (usage.balances ?? []).find((row) => Number.isFinite(Number(row.amount)));
  if (!balance) return undefined;
  const amount = Number(balance.amount);
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat(language, {
      style: 'currency',
      currency: balance.currency,
      currencyDisplay: 'code',
    }).format(amount);
  } catch {
    formatted = `${balance.currency} ${balance.amount}`;
  }
  return {
    summary: formatted,
    sourceLabel: formatted,
    level: 'normal',
    accessibilityLabel: formatted,
  };
}

export function formatPluginEngineModelQuota(
  usage: GhostHarnessUsage | null | undefined,
  modelId: string,
  now: number,
  countdown: (resetsAtSeconds: number, now: number, windowMinutes?: number | null) => string | null,
  modelName?: string | null,
  exhaustedLabel?: string,
  knownMultiPool = false,
): string | null {
  if (!usage?.windows?.length || !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return null;
  const { primary, windows } = pickPluginModelPickerWindow(
    usage,
    { id: modelId, displayName: modelName },
    now,
    { prefer: 'weekly', ...(knownMultiPool ? { knownMultiPool: true } : {}) },
  );
  if (!primary) return null;
  const exhausted = windows.filter(
    (row) =>
      row.remainingPercent <= 0 &&
      !(typeof row.resetsAt === 'number' && Number.isFinite(row.resetsAt) && row.resetsAt > 0 && row.resetsAt <= now),
  );
  if (exhausted.length > 0) {
    const validResetMs = (value: number | undefined): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
    const latest = exhausted.reduce((best, row) =>
      validResetMs(row.resetsAt) >= validResetMs(best.resetsAt) ? row : best,
    );
    const resetsAtSec =
      typeof latest.resetsAt === 'number' && Number.isFinite(latest.resetsAt) && latest.resetsAt > 0
        ? latest.resetsAt / 1000
        : null;
    const reset = resetsAtSec !== null ? countdown(resetsAtSec, now, effectivePluginWindowMinutes(latest)) : null;
    return [reset, exhaustedLabel ?? '0%'].filter(Boolean).join(' · ');
  }
  const resetsAtSec =
    typeof primary.resetsAt === 'number' && Number.isFinite(primary.resetsAt) && primary.resetsAt > 0
      ? primary.resetsAt / 1000
      : null;
  const reset = resetsAtSec !== null ? countdown(resetsAtSec, now, effectivePluginWindowMinutes(primary)) : null;
  return [reset, `${Math.round(clampPluginQuotaPercent(primary.remainingPercent))}%`]
    .filter(Boolean)
    .join(' · ');
}

export function buildPluginEngineGroups(
  options: { engines: readonly MobilePluginEngine[]; active: MobilePluginEngineSelection | null },
  query: string,
  labels: {
    defaultModel: string;
    effort(id: PluginEngineEffort): string;
    unavailable(name: string, hint?: string): string;
    remoteTitle?(engineName: string, deviceName: string): string;
    modelQuota?(engine: MobilePluginEngine, modelId: string, modelName?: string): string | null;
  },
): UnifiedMobilePluginEngineGroup[] {
  const needle = query.trim().toLowerCase();
  const groups: UnifiedMobilePluginEngineGroup[] = [];
  for (const engine of options.engines) {
    const selectable = isPluginEngineSelectable(engine);
    const active = isSamePluginEngineChoice(options.active, engine) ? options.active : null;
    if ((!selectable || engine.hidden) && !active) continue;
    const choiceKey = pluginEngineChoiceKey(engine);
    const deviceLabel = engine.deviceId ? (engine.deviceName ?? engine.deviceId) : null;
    const groupTitle = deviceLabel
      ? (labels.remoteTitle ? labels.remoteTitle(engine.name, deviceLabel) : `${engine.name} · ${deviceLabel}`)
      : engine.name;
    const engineMatches = !needle
      || engine.name.toLowerCase().includes(needle)
      || (deviceLabel ? deviceLabel.toLowerCase().includes(needle) : false);
    const rows = pluginEngineModelRows(engine, active?.modelId)
      .filter((model) => engineMatches
        || [model.isDefault ? labels.defaultModel : model.displayName, model.description]
          .some((text) => text?.toLowerCase().includes(needle)))
      .map((model): UnifiedMobilePluginEngineRow => {
        const selected = !!active && active.modelId === model.id;
        const effort = resolvePluginEngineEffort(engine, model.id, selected ? active?.effort : undefined);
        const quotaLabel = labels.modelQuota?.(engine, model.id, model.isDefault ? undefined : model.displayName) ?? null;
        return {
          key: `${choiceKey}#${model.id}`,
          providerId: engine.providerId,
          ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
          ...(engine.deviceId ? { remoteDevice: { deviceId: engine.deviceId, name: deviceLabel! } } : {}),
          modelId: model.id,
          title: model.isDefault ? labels.defaultModel : model.displayName,
          ...(model.description ? { subtitle: model.description } : {}),
          ...(quotaLabel ? { quotaLabel } : {}),
          engineName: engine.name,
          ...(!selectable ? { notice: labels.unavailable(engine.name, engine.availability.message) } : {}),
          ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
          ...(engine.providerId.startsWith('sroute:') ? { routed: true } : {}),
          effort,
          efforts: [...model.efforts],
          ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
          effortLabel: effort ? labels.effort(effort) : '',
          selected,
          disabled: !selectable,
        };
      });
    if (rows.length) {
      groups.push({
        key: `plugin-engine:${choiceKey}`,
        providerId: engine.providerId,
        ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
        choiceKey,
        title: groupTitle,
        rows,
      });
    }
  }
  return groups;
}

export function resolveMobilePluginEngineFavorite(
  item: MobileModelFavorite,
  engines: readonly MobilePluginEngine[],
  labels: {
    defaultModel: string;
    effort(id: PluginEngineEffort): string;
    modelQuota?(engine: MobilePluginEngine, modelId: string, modelName?: string): string | null;
  },
): UnifiedMobilePluginEngineRow | null {
  let engine: MobilePluginEngine | undefined;
  if (isPluginEngineProviderId(item.providerId)) {
    engine = engines.find((candidate) => candidate.providerId === item.providerId && !candidate.deviceId);
  } else {
    const agentDevice = parseAgentDeviceFavoriteSource(item.providerId);
    if (agentDevice && isPluginEngineProviderId(agentDevice.providerId)) {
      engine = engines.find(
        (candidate) => candidate.providerId === agentDevice.providerId && candidate.deviceId === agentDevice.deviceId,
      );
    } else {
      const share = parseProviderShareFavoriteSource(item.providerId);
      if (share && isPluginEngineProviderId(share.providerId)) {
        engine = engines.find(
          (candidate) =>
            candidate.providerId === share.providerId
            && !!candidate.favoriteSource
            && providerShareFavoriteWireKey(candidate.favoriteSource) === item.providerId,
        );
      }
    }
  }
  if (!engine || !isPluginEngineSelectable(engine)) return null;
  let title: string;
  let efforts: PluginEngineEffort[];
  let defaultEffort: PluginEngineEffort | undefined;
  if (item.modelId === PLUGIN_ENGINE_DEFAULT_MODEL) {
    if (engine.defaultModelAllowed === false) return null;
    title = labels.defaultModel;
    efforts = [];
  } else {
    const model = engine.models.find((candidate) => candidate.id === item.modelId);
    if (!model) return null;
    title = model.displayName;
    efforts = [...model.efforts];
    defaultEffort = model.defaultEffort;
  }
  const effort = resolvePluginEngineEffort(engine, item.modelId, item.effort);
  const deviceLabel = engine.deviceId ? (engine.deviceName ?? engine.deviceId) : null;
  const quotaLabel = labels.modelQuota?.(engine, item.modelId, item.modelId === PLUGIN_ENGINE_DEFAULT_MODEL ? undefined : title) ?? null;
  return {
    key: item.uid,
    providerId: engine.providerId,
    ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
    ...(engine.deviceId ? { remoteDevice: { deviceId: engine.deviceId, name: deviceLabel! } } : {}),
    modelId: item.modelId,
    title,
    subtitle: deviceLabel ? `${engine.name} · ${deviceLabel}` : engine.name,
    ...(quotaLabel ? { quotaLabel } : {}),
    engineName: engine.name,
    ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
    effort,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    effortLabel: effort ? labels.effort(effort) : '',
    selected: false,
    disabled: false,
    favorite: item,
  };
}

export function matchesPluginEngineFavoriteQuery(
  row: UnifiedMobilePluginEngineRow,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.title, row.subtitle, row.engineName, row.remoteDevice?.name, row.modelId]
    .some((value) => value?.toLowerCase().includes(needle));
}

interface CacheEntry {
  engines: MobilePluginEngine[];
  supported: boolean;
  settledUnavailable?: boolean;
}

const EMPTY_ENGINES: MobilePluginEngine[] = [];
const EMPTY_ENTRY: CacheEntry = { engines: EMPTY_ENGINES, supported: false };
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<void>>();
const deviceInvalidationGen = new Map<string, number>();
const deviceLoadedGen = new Map<string, number>();
const rereadAfterInFlight = new Map<string, PluginEngineReader | undefined>();
const lastAppliedReconnectEpoch = new Map<string, number>();
interface ControlledCatalogDeadline {
  wallUntil: number;
  monoUntil: number;
}

const controlledCache = new Map<string, CacheEntry>();
const unsettledControlledLocations = new Set<string>();
const controlledInFlight = new Map<string, Promise<void>>();
const controlledCatalogFreshUntil = new Map<string, ControlledCatalogDeadline>();
const controlledSourceInvalidationGen = new Map<string, number>();
const controlledSourceLoadedGen = new Map<string, number>();
const controlledRereadAfterInFlight = new Set<string>();
const controlledForceRereadAfterInFlight = new Set<string>();
const controlledLocationsCache = new Map<string, ControlledPluginEngineLocation[]>();
const controlledLocationsInFlight = new Map<string, Promise<ControlledPluginEngineLocation[]>>();
const controlledLocationsFreshUntil = new Map<string, ControlledCatalogDeadline>();
const controlledHostInvalidationGen = new Map<string, number>();
const controlledLocationsInvalidationGen = new Map<string, number>();
const controlledLocationsLoadedGen = new Map<string, number>();
const controlledLocationsRereadAfterInFlight = new Set<string>();
const CONTROLLED_REREAD_MS = 15_000;
export const CONTROLLED_CATALOG_FAILURE_BACKOFF_MS = [5_000, 10_000, 20_000, 60_000] as const;
const MAX_CONTROLLED_BACKOFF_ENTRIES = 256;
interface TransientFailureBackoff {
  consecutiveFailures: number;
  retryDeadline: ControlledCatalogDeadline;
}
const controlledFailureBackoff = new Map<string, TransientFailureBackoff>();
const controlledLocationsFailureBackoff = new Map<string, TransientFailureBackoff>();
let controlledBackoffResetEpoch = 0;
const controlledDeviceBackoffEpoch = new Map<string, number>();
const controlledLocationsBackoffEpoch = new Map<string, number>();
const controlledSourceBackoffEpoch = new Map<string, number>();
export const MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS = 250;
const pushNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingResumeNotifyDeviceIds = new Set<string>();
const pendingResumeNotifyHostIds = new Set<string>();
const trailingReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
const controlledRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const controlledRetryAttempts = new Map<string, { generation: number; attempt: number }>();
const controlledRetryQueue: Array<{ retryKey: string; work: () => Promise<unknown> }> = [];
let controlledRetryActive = 0;
const STALE_READ_RETRY_DELAYS_MS = [1_500, 4_000, 8_000] as const;
const staleReadRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const staleReadRetryAttempts = new Map<string, { generation: number; attempt: number }>();
const deviceNotifyVersion = new Map<string, number>();
const controlledNotifyVersion = new Map<string, number>();
const activeDeviceReaders = new Map<string, number>();
const activeControlledReaders = new Map<string, number>();
const listeners = new Set<() => void>();
const invalidationListeners = new Set<() => void>();
let version = 0;

function retainCount(map: Map<string, number>, key: string): () => void {
  map.set(key, (map.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (map.get(key) ?? 0) - 1;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  };
}

export function retainActivePluginEngineReader(deviceId: string): () => void {
  if (!deviceId) return () => {};
  return retainCount(activeDeviceReaders, deviceId);
}

export function retainActiveControlledPluginEngineReader(controlledDeviceId: string): () => void {
  if (!controlledDeviceId) return () => {};
  return retainCount(activeControlledReaders, controlledDeviceId);
}

export function hasActiveDeviceReader(deviceId: string): boolean {
  return (activeDeviceReaders.get(deviceId) ?? 0) > 0;
}

export function hasActiveControlledReader(controlledDeviceId: string): boolean {
  return (activeControlledReaders.get(controlledDeviceId) ?? 0) > 0;
}

function isPluginEngineCacheStale(deviceId: string): boolean {
  return (deviceInvalidationGen.get(deviceId) ?? 0) > (deviceLoadedGen.get(deviceId) ?? 0);
}

function controlledReadGen(controlledDeviceId: string, agentDeviceId: string): number {
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  return (controlledHostInvalidationGen.get(controlledDeviceId) ?? 0)
    + (controlledSourceInvalidationGen.get(key) ?? 0);
}

function isControlledPluginEngineCacheStale(controlledDeviceId: string, agentDeviceId: string): boolean {
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  return controlledReadGen(controlledDeviceId, agentDeviceId) > (controlledSourceLoadedGen.get(key) ?? 0);
}

function controlledLocationsReadGen(controlledDeviceId: string): number {
  return (controlledHostInvalidationGen.get(controlledDeviceId) ?? 0)
    + (controlledLocationsInvalidationGen.get(controlledDeviceId) ?? 0);
}

function isControlledLocationsCacheStale(controlledDeviceId: string): boolean {
  return controlledLocationsReadGen(controlledDeviceId)
    > (controlledLocationsLoadedGen.get(controlledDeviceId) ?? 0);
}

function controlledDeviceEpochInUse(deviceId: string): boolean {
  if (controlledLocationsInFlight.has(deviceId)) return true;
  for (const key of controlledInFlight.keys()) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && (pair[0] === deviceId || pair[1] === deviceId)) return true;
    } catch {
    }
  }
  return false;
}

function controlledLocationsEpochInUse(deviceId: string): boolean {
  return controlledLocationsInFlight.has(deviceId);
}

function bumpEpochMap(map: Map<string, number>, key: string, keep?: (key: string) => boolean): void {
  const next = (map.get(key) ?? 0) + 1;
  map.delete(key);
  map.set(key, next);
  while (map.size > MAX_CONTROLLED_BACKOFF_ENTRIES) {
    const victim = [...map.keys()].find(candidate => !keep?.(candidate));
    if (victim === undefined) break;
    map.delete(victim);
  }
}

function controlledSourceBackoffEpochOf(
  controlledDeviceId: string,
  agentDeviceId: string,
  key: string,
): number {
  return controlledBackoffResetEpoch
    + (controlledDeviceBackoffEpoch.get(controlledDeviceId) ?? 0)
    + (controlledDeviceBackoffEpoch.get(agentDeviceId) ?? 0)
    + (controlledSourceBackoffEpoch.get(key) ?? 0);
}

function controlledLocationsBackoffEpochOf(controlledDeviceId: string): number {
  return controlledBackoffResetEpoch
    + (controlledDeviceBackoffEpoch.get(controlledDeviceId) ?? 0)
    + (controlledLocationsBackoffEpoch.get(controlledDeviceId) ?? 0);
}

function controlledCatalogDeadline(delayMs: number): ControlledCatalogDeadline {
  return { wallUntil: Date.now() + delayMs, monoUntil: performance.now() + delayMs };
}

function isControlledCatalogWindowOpen(deadline: ControlledCatalogDeadline | undefined): boolean {
  return deadline !== undefined && Date.now() < deadline.wallUntil && performance.now() < deadline.monoUntil;
}

function controlledCatalogRemainingMs(deadline: ControlledCatalogDeadline): number {
  return Math.min(deadline.wallUntil - Date.now(), deadline.monoUntil - performance.now());
}

function addControlledRetryDeviceIds(keys: Iterable<string>, into: Set<string>): void {
  for (const retryKey of keys) {
    if (retryKey.startsWith('locations:')) {
      into.add(retryKey.slice('locations:'.length));
      continue;
    }
    if (!retryKey.startsWith('catalog:')) continue;
    try {
      const pair = JSON.parse(retryKey.slice('catalog:'.length)) as unknown;
      if (Array.isArray(pair) && typeof pair[0] === 'string') into.add(pair[0]);
    } catch {
    }
  }
}

function recordTransientFailureBackoff(
  map: Map<string, TransientFailureBackoff>,
  key: string,
): void {
  const prev = map.get(key);
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const delay = CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[
    Math.min(consecutiveFailures - 1, CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.length - 1)
  ]!;
  map.delete(key);
  map.set(key, { consecutiveFailures, retryDeadline: controlledCatalogDeadline(delay) });
  while (map.size > MAX_CONTROLLED_BACKOFF_ENTRIES) {
    map.delete(map.keys().next().value!);
  }
}

export function resetControlledPluginEnginesBackoff(deviceId?: string): void {
  if (!deviceId) {
    controlledBackoffResetEpoch += 1;
    const affectedDeviceIds = new Set<string>([
      ...controlledLocationsFailureBackoff.keys(),
      ...controlledDeviceBackoffEpoch.keys(),
      ...controlledLocationsInFlight.keys(),
    ]);
    for (const key of [...controlledFailureBackoff.keys(), ...controlledInFlight.keys()]) {
      try {
        const pair = JSON.parse(key) as unknown;
        if (Array.isArray(pair) && typeof pair[0] === 'string') affectedDeviceIds.add(pair[0]);
      } catch {
      }
    }
    for (const [key, entry] of controlledCache) {
      try {
        const pair = JSON.parse(key) as unknown;
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
        const settled = entry.supported === true || entry.settledUnavailable === true;
        if (settled && !isControlledPluginEngineCacheStale(pair[0], pair[1])) continue;
        affectedDeviceIds.add(pair[0]);
      } catch {
      }
    }
    for (const hostId of unsettledControlledLocations) affectedDeviceIds.add(hostId);
    for (const hostId of controlledLocationsCache.keys()) {
      if (isControlledLocationsCacheStale(hostId) || unsettledControlledLocations.has(hostId)) {
        affectedDeviceIds.add(hostId);
      }
    }
    addControlledRetryDeviceIds(controlledRetryTimers.keys(), affectedDeviceIds);
    addControlledRetryDeviceIds(controlledRetryAttempts.keys(), affectedDeviceIds);
    controlledFailureBackoff.clear();
    controlledLocationsFailureBackoff.clear();
    for (const retryKey of new Set([...controlledRetryTimers.keys(), ...controlledRetryAttempts.keys()])) {
      clearControlledRetry(retryKey);
    }
    for (const affectedDeviceId of affectedDeviceIds) {
      controlledNotifyVersion.set(
        affectedDeviceId,
        (controlledNotifyVersion.get(affectedDeviceId) ?? 0) + 1,
      );
    }
    if (affectedDeviceIds.size > 0) {
      for (const listener of invalidationListeners) listener();
    }
    return;
  }
  bumpEpochMap(controlledDeviceBackoffEpoch, deviceId, controlledDeviceEpochInUse);
  controlledLocationsFailureBackoff.delete(deviceId);
  clearControlledRetry(`locations:${deviceId}`);
  const retryKeys = new Set([
    ...controlledFailureBackoff.keys(),
    ...[...controlledRetryTimers.keys(), ...controlledRetryAttempts.keys()]
      .filter(key => key.startsWith('catalog:'))
      .map(key => key.slice('catalog:'.length)),
  ]);
  for (const key of retryKeys) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && pair.length === 2 && (pair[0] === deviceId || pair[1] === deviceId)) {
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
      }
    } catch {
    }
  }
}

function clearPushNotifyTimers(): void {
  for (const timer of pushNotifyTimers.values()) clearTimeout(timer);
  pushNotifyTimers.clear();
  pendingResumeNotifyDeviceIds.clear();
  pendingResumeNotifyHostIds.clear();
  for (const timer of trailingReadTimers.values()) clearTimeout(timer);
  trailingReadTimers.clear();
}

function scheduleTrailingRead(key: string, work: () => void): void {
  if (trailingReadTimers.has(key)) return;
  const timer = setTimeout(() => {
    if (trailingReadTimers.get(key) === timer) trailingReadTimers.delete(key);
    work();
  }, MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
  (timer as unknown as { unref?: () => void })?.unref?.();
  trailingReadTimers.set(key, timer);
}

function scheduleStaleReadRetry(
  deviceId: string,
  reader: PluginEngineReader,
  options?: { isActive?: () => boolean },
): void {
  if (staleReadRetryTimers.has(deviceId)) return;
  const generation = deviceInvalidationGen.get(deviceId) ?? 0;
  const recorded = staleReadRetryAttempts.get(deviceId);
  const attempt = recorded?.generation === generation ? recorded.attempt : 0;
  if (attempt >= STALE_READ_RETRY_DELAYS_MS.length) return;
  staleReadRetryAttempts.set(deviceId, { generation, attempt: attempt + 1 });
  const timer = setTimeout(() => {
    if (staleReadRetryTimers.get(deviceId) === timer) staleReadRetryTimers.delete(deviceId);
    const checkActive = options?.isActive ?? (() => hasActiveDeviceReader(deviceId));
    if (!checkActive()) return;
    if (!isPluginEngineCacheStale(deviceId) && hasSettledPluginEngineCatalogue(deviceId)) return;
    void loadPluginEngines(deviceId, reader, options);
  }, STALE_READ_RETRY_DELAYS_MS[attempt]);
  (timer as unknown as { unref?: () => void })?.unref?.();
  staleReadRetryTimers.set(deviceId, timer);
}

function clearStaleReadRetry(deviceId: string): void {
  const timer = staleReadRetryTimers.get(deviceId);
  if (timer) {
    clearTimeout(timer);
    staleReadRetryTimers.delete(deviceId);
  }
  staleReadRetryAttempts.delete(deviceId);
}

const CONTROLLED_CATALOG_RETRY_PREFIX = 'catalog:';
const CONTROLLED_LOCATIONS_RETRY_PREFIX = 'locations:';

function isControlledRetryActive(retryKey: string): boolean {
  if (controlledRetryTimers.has(retryKey)) return true;
  if (controlledRetryQueue.some((entry) => entry.retryKey === retryKey)) return true;
  if (retryKey.startsWith(CONTROLLED_CATALOG_RETRY_PREFIX)) {
    return controlledInFlight.has(retryKey.slice(CONTROLLED_CATALOG_RETRY_PREFIX.length));
  }
  if (retryKey.startsWith(CONTROLLED_LOCATIONS_RETRY_PREFIX)) {
    return controlledLocationsInFlight.has(retryKey.slice(CONTROLLED_LOCATIONS_RETRY_PREFIX.length));
  }
  return false;
}

function reserveControlledRetryBudget(
  retryKey: string,
  entry: { generation: number; attempt: number },
): boolean {
  if (!controlledRetryAttempts.has(retryKey) && controlledRetryAttempts.size >= MAX_CONTROLLED_BACKOFF_ENTRIES) {
    const idleKey = [...controlledRetryAttempts.keys()].find((key) => !isControlledRetryActive(key));
    if (idleKey === undefined) return false;
    controlledRetryAttempts.delete(idleKey);
  }
  controlledRetryAttempts.delete(retryKey);
  controlledRetryAttempts.set(retryKey, entry);
  return true;
}

function drainControlledRetryQueue(): void {
  while (controlledRetryActive < CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY && controlledRetryQueue.length > 0) {
    const next = controlledRetryQueue.shift()!;
    controlledRetryActive += 1;
    let running: Promise<unknown>;
    try {
      running = Promise.resolve(next.work());
    } catch {
      running = Promise.resolve();
    }
    void running
      .catch(() => undefined)
      .finally(() => {
        controlledRetryActive -= 1;
        drainControlledRetryQueue();
      });
  }
}

function enqueueControlledRetry(retryKey: string, work: () => Promise<unknown>): void {
  controlledRetryQueue.push({ retryKey, work });
  drainControlledRetryQueue();
}

function scheduleControlledRetryAfterBackoff(
  retryKey: string,
  generation: number,
  delayMs: number,
  work: () => Promise<unknown>,
): void {
  if (controlledRetryTimers.has(retryKey)) return;
  const recorded = controlledRetryAttempts.get(retryKey);
  const attempt = recorded?.generation === generation ? recorded.attempt : 0;
  if (attempt >= CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.length) return;
  if (!reserveControlledRetryBudget(retryKey, { generation, attempt: attempt + 1 })) return;
  const timer = setTimeout(() => {
    if (controlledRetryTimers.get(retryKey) === timer) controlledRetryTimers.delete(retryKey);
    enqueueControlledRetry(retryKey, work);
  }, Math.max(0, Math.ceil(delayMs)));
  (timer as unknown as { unref?: () => void })?.unref?.();
  controlledRetryTimers.set(retryKey, timer);
}

function clearControlledRetry(retryKey: string): void {
  const timer = controlledRetryTimers.get(retryKey);
  if (timer) clearTimeout(timer);
  controlledRetryTimers.delete(retryKey);
  controlledRetryAttempts.delete(retryKey);
  for (let index = controlledRetryQueue.length - 1; index >= 0; index -= 1) {
    if (controlledRetryQueue[index]?.retryKey === retryKey) controlledRetryQueue.splice(index, 1);
  }
}

function scheduleCoalescedInvalidationNotify(key: string, bumpTargets: () => void): void {
  if (pushNotifyTimers.has(key)) return;
  const timer = setTimeout(() => {
    if (pushNotifyTimers.get(key) === timer) pushNotifyTimers.delete(key);
    bumpTargets();
    for (const listener of invalidationListeners) listener();
    publish();
  }, MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
  (timer as unknown as { unref?: () => void })?.unref?.();
  pushNotifyTimers.set(key, timer);
}

export function controlledPluginEngineCacheKey(controlledDeviceId: string, agentDeviceId: string): string {
  return JSON.stringify([controlledDeviceId, agentDeviceId]);
}

function readControlledFavoriteSource(value: unknown, agentDeviceId: string): ProviderShareFavoriteSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const owner = source.owner && typeof source.owner === 'object' && !Array.isArray(source.owner)
    ? source.owner as Record<string, unknown>
    : null;
  if (
    typeof source.shareId !== 'string' || !source.shareId
    || typeof source.memberId !== 'string' || !source.memberId
    || typeof source.providerId !== 'string' || !source.providerId
    || agentDeviceId !== `share:${source.shareId}`
    || (owner?.region !== 'cn' && owner?.region !== 'global')
  ) {
    return undefined;
  }
  return {
    shareId: source.shareId,
    memberId: source.memberId,
    providerId: source.providerId,
    owner: { region: owner.region },
  };
}

export function parseControlledModelLocations(
  controlledDeviceId: string,
  raw: unknown,
): ControlledPluginEngineLocation[] {
  const list = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { locations?: unknown }).locations
    : undefined;
  if (!Array.isArray(list)) return [];
  const out: ControlledPluginEngineLocation[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const agentDeviceId = typeof record.agentDeviceId === 'string' ? record.agentDeviceId.trim() : '';
    if (!agentDeviceId || agentDeviceId === controlledDeviceId || seen.has(agentDeviceId)) continue;
    const favoriteSource = readControlledFavoriteSource(record.favoriteSource, agentDeviceId);
    const rawFavoriteProviderId = record.favoriteSource && typeof record.favoriteSource === 'object' && !Array.isArray(record.favoriteSource)
      && typeof (record.favoriteSource as Record<string, unknown>).providerId === 'string'
      ? (record.favoriteSource as Record<string, unknown>).providerId as string
      : undefined;
    if (isProviderShareAgentDeviceId(agentDeviceId) && rawFavoriteProviderId !== undefined && !isPluginEngineProviderId(rawFavoriteProviderId)) {
      continue;
    }
    seen.add(agentDeviceId);
    out.push({
      agentDeviceId,
      name: text(record.name, 120) ?? agentDeviceId,
      ...(favoriteSource ? { favoriteSource } : {}),
    });
  }
  return out;
}

export function normalizeOfferedRemotePluginEngines(
  raw: unknown,
  meta: { deviceId: string; deviceName?: string; favoriteSource?: ProviderShareFavoriteSource },
): MobilePluginEngine[] {
  return normalizePluginEngines(raw)
    .filter((engine) =>
      isPluginEngineOfferedRemotely(engine)
      && (engine.models.length > 0 || engine.defaultModelAllowed !== false))
    .map((engine) => {
      const next: MobilePluginEngine = {
        ...engine,
        deviceId: meta.deviceId,
        ...(meta.deviceName ? { deviceName: meta.deviceName } : {}),
        ...(meta.favoriteSource ? { favoriteSource: meta.favoriteSource } : {}),
      };
      delete next.hidden;
      if (isProviderShareAgentDeviceId(meta.deviceId)) delete next.reportsUsage;
      return next;
    });
}

const hydratedDiskEnginesCache = new WeakMap<readonly MobilePluginEngine[], readonly MobilePluginEngine[]>();

function canUseColdStartPluginEngines(): boolean {
  const scope = getColdStartScope();
  if (!scope) return false;
  const owner = getMobileAuthOwner();
  if (owner.switching) return false;
  if (!owner.accountKey || scope.accountKey !== owner.accountKey) return false;
  return scope.relayKey === coldStartRelayKey(getActiveSelfHostedRelay());
}

function hydrateDiskPluginEngines(engines: readonly MobilePluginEngine[]): readonly MobilePluginEngine[] {
  if (engines.length === 0) return EMPTY_ENGINES;
  const cached = hydratedDiskEnginesCache.get(engines);
  if (cached) return cached;
  const hydrated = engines.map((engine) =>
    engine.harnessBrand === 'antigravity' && !engine.iconDataUrl
      ? { ...engine, iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL }
      : engine,
  );
  hydratedDiskEnginesCache.set(engines, hydrated);
  return hydrated;
}

function diskControlledLocations(controlledDeviceId: string): ControlledPluginEngineLocation[] | null {
  if (!controlledDeviceId || !canUseColdStartPluginEngines()) return null;
  return getColdStartValue('controlledPluginLocations', controlledDeviceId);
}

export function setCachedControlledPluginEngines(
  controlledDeviceId: string,
  agentDeviceId: string,
  engines: MobilePluginEngine[],
  supported: boolean,
  settledUnavailable = false,
): boolean {
  ensureOwnerSubscription();
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  const previous = controlledCache.get(key);
  if (
    previous
    && previous.supported === supported
    && (previous.settledUnavailable === true) === settledUnavailable
    && sameEngines(previous.engines, engines)
  ) return false;
  controlledCache.set(key, {
    engines: engines.length ? engines : EMPTY_ENGINES,
    supported,
    ...(settledUnavailable ? { settledUnavailable: true } : {}),
  });
  if (canUseColdStartPluginEngines()) {
    putColdStartValue('controlledPluginEngines', `${controlledDeviceId} ${agentDeviceId}`, {
      supported,
      engines,
    });
  }
  publish();
  return true;
}

export function getCachedControlledPluginEngines(
  controlledDeviceId: string | null | undefined,
  agentDeviceId: string | null | undefined,
): readonly MobilePluginEngine[] {
  if (!controlledDeviceId || !agentDeviceId) return EMPTY_ENGINES;
  const live = controlledCache.get(controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId));
  if (live) return live.engines;
  if (!canUseColdStartPluginEngines()) return EMPTY_ENGINES;
  const disk = getColdStartValue('controlledPluginEngines', `${controlledDeviceId} ${agentDeviceId}`);
  return disk ? hydrateDiskPluginEngines(disk.engines) : EMPTY_ENGINES;
}

export function hasSettledControlledPluginEngineCatalogue(
  controlledDeviceId: string | null | undefined,
  agentDeviceId: string | null | undefined,
): boolean {
  if (!controlledDeviceId || !agentDeviceId) return false;
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  const entry = controlledCache.get(key);
  if (!entry) return false;
  if (entry.supported !== true && entry.settledUnavailable !== true) return false;
  return !isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId);
}

const EVICT_CONTROLLED_CATALOG_ERROR_CODES = new Set([
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
  'REMOTE_AGENT_SHARE_PAUSED',
  'REMOTE_AGENT_SHARE_REMOVED',
]);

function shouldEvictControlledCatalogError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && EVICT_CONTROLLED_CATALOG_ERROR_CODES.has(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  const bracketCode = /^\[([A-Z_]+)\]/.exec(message)?.[1];
  if (bracketCode && EVICT_CONTROLLED_CATALOG_ERROR_CODES.has(bracketCode)) {
    return true;
  }
  for (const candidate of EVICT_CONTROLLED_CATALOG_ERROR_CODES) {
    if (message.includes(candidate)) return true;
  }
  return false;
}

function snapshotControlledSourceReadGens(controlledDeviceId: string): Map<string, number> {
  const snapshot = new Map<string, number>();
  const keys = new Set([
    ...controlledCache.keys(),
    ...controlledInFlight.keys(),
    ...controlledFailureBackoff.keys(),
  ]);
  for (const key of keys) {
    try {
      const pair = JSON.parse(key);
      if (Array.isArray(pair) && pair.length === 2 && pair[0] === controlledDeviceId && typeof pair[1] === 'string') {
        snapshot.set(key, controlledReadGen(controlledDeviceId, pair[1]));
      }
    } catch {
    }
  }
  return snapshot;
}

function evictMissingControlledCatalogs(
  controlledDeviceId: string,
  allowedAgentDeviceIds: ReadonlySet<string>,
  sourceReadGens: ReadonlyMap<string, number>,
): boolean {
  let evicted = false;
  const keys = new Set([
    ...controlledCache.keys(),
    ...controlledInFlight.keys(),
    ...controlledFailureBackoff.keys(),
  ]);
  for (const key of keys) {
    let pair: unknown;
    try {
      pair = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== controlledDeviceId) continue;
    const agentDeviceId = typeof pair[1] === 'string' ? pair[1] : '';
    if (allowedAgentDeviceIds.has(agentDeviceId)) continue;
    if (sourceReadGens.get(key) !== controlledReadGen(controlledDeviceId, agentDeviceId)) continue;
    const entry = controlledCache.get(key);
    const fresh = (controlledSourceLoadedGen.get(key) ?? 0) >= (sourceReadGens.get(key) ?? 0);
    if (entry && fresh && (entry.settledUnavailable === true || (entry.supported === true && entry.engines.length === 0))) continue;
    if (agentDeviceId) {
      controlledCache.set(key, { engines: EMPTY_ENGINES, supported: false, settledUnavailable: true });
      controlledSourceLoadedGen.set(
        key,
        Math.max(controlledSourceLoadedGen.get(key) ?? 0, controlledReadGen(controlledDeviceId, agentDeviceId)),
      );
    } else {
      controlledCache.delete(key);
    }
    controlledCatalogFreshUntil.delete(key);
    controlledFailureBackoff.delete(key);
    controlledInFlight.delete(key);
    controlledRereadAfterInFlight.delete(key);
    controlledForceRereadAfterInFlight.delete(key);
    if (agentDeviceId && canUseColdStartPluginEngines()) {
      putColdStartValue('controlledPluginEngines', `${controlledDeviceId} ${agentDeviceId}`, null);
    }
    evicted = true;
  }
  return evicted;
}

function refreshReappearedControlledCatalogs(
  controlledDeviceId: string,
  presentAgentDeviceIds: ReadonlySet<string>,
  previousAgentDeviceIds: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const [key, entry] of controlledCache) {
    if (entry.settledUnavailable !== true && !(entry.supported === true && entry.engines.length === 0)) continue;
    try {
      const pair = JSON.parse(key) as unknown;
      if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== controlledDeviceId || typeof pair[1] !== 'string') continue;
      const agentDeviceId = pair[1];
      if (!presentAgentDeviceIds.has(agentDeviceId) || previousAgentDeviceIds.has(agentDeviceId)) continue;
      controlledSourceInvalidationGen.set(key, (controlledSourceInvalidationGen.get(key) ?? 0) + 1);
      controlledCatalogFreshUntil.delete(key);
      controlledFailureBackoff.delete(key);
      clearControlledRetry(`catalog:${key}`);
      bumpEpochMap(controlledSourceBackoffEpoch, key, candidate => controlledInFlight.has(candidate));
      if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
      changed = true;
    } catch {
    }
  }
  return changed;
}

export function loadControlledPluginEngines(
  controlledDeviceId: string,
  agentDeviceId: string,
  invoke: RemoteInvoke,
  options?: {
    force?: boolean;
    deviceName?: string;
    favoriteSource?: ProviderShareFavoriteSource;
    isActive?: () => boolean;
  },
): Promise<void> {
  ensureOwnerSubscription();
  const owner = getMobileAuthOwner();
  if (!owner.accountId || !controlledDeviceId || !agentDeviceId || isSharedTaskPeer(controlledDeviceId)) {
    return Promise.resolve();
  }
  const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
  const isOwnerAndRelayCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  const existing = controlledInFlight.get(key);
  if (existing) {
    if (!hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)) {
      controlledRereadAfterInFlight.add(key);
      if (options?.force) controlledForceRereadAfterInFlight.add(key);
    }
    return existing;
  }
  const stale = isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId);
  const backoff = controlledFailureBackoff.get(key);
  if (!options?.force && isControlledCatalogWindowOpen(backoff?.retryDeadline)) {
    const checkActive = options?.isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
    if (backoff && checkActive() && !hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)) {
      scheduleControlledRetryAfterBackoff(
        `catalog:${key}`,
        controlledReadGen(controlledDeviceId, agentDeviceId),
        controlledCatalogRemainingMs(backoff.retryDeadline),
        async () => {
          if (!isMobileAuthOwnerCurrent(owner)) return;
          if (!checkActive()) return;
          if (!isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId)
            && hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)) return;
          await loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke, options);
        },
      );
    }
    return Promise.resolve();
  }
  if (!options?.force && !stale && controlledCache.has(key) && isControlledCatalogWindowOpen(controlledCatalogFreshUntil.get(key))) {
    return Promise.resolve();
  }
  const startGen = controlledReadGen(controlledDeviceId, agentDeviceId);
  const startBackoffEpoch = controlledSourceBackoffEpochOf(controlledDeviceId, agentDeviceId, key);
  const answersInvalidation = startGen > (controlledSourceLoadedGen.get(key) ?? 0);
  const run = invoke<unknown>(controlledDeviceId, 'maker:model-catalog:read', [{
    op: 'read',
    agentDeviceId,
    channel: 'maker:list-plugin-engines',
    args: [],
  }])
    .then((raw) => {
      if (!isOwnerAndRelayCurrent() || controlledInFlight.get(key) !== run) return;
      controlledFailureBackoff.delete(key);
      clearControlledRetry(`catalog:${key}`);
      const currentGen = controlledReadGen(controlledDeviceId, agentDeviceId);
      controlledSourceLoadedGen.set(key, Math.max(controlledSourceLoadedGen.get(key) ?? 0, startGen));
      if (currentGen === startGen) controlledCatalogFreshUntil.set(key, controlledCatalogDeadline(CONTROLLED_REREAD_MS));
      const offered = normalizeOfferedRemotePluginEngines(raw, {
        deviceId: agentDeviceId,
        deviceName: options?.deviceName,
        favoriteSource: options?.favoriteSource,
      });
      const published = setCachedControlledPluginEngines(controlledDeviceId, agentDeviceId, offered, true);
      if (!published && answersInvalidation && currentGen === startGen) publish();
    })
    .catch((error: unknown) => {
      if (!isOwnerAndRelayCurrent() || controlledInFlight.get(key) !== run) return;
      if (shouldEvictControlledCatalogError(error)) {
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
        const currentGen = controlledReadGen(controlledDeviceId, agentDeviceId);
        controlledSourceLoadedGen.set(key, Math.max(controlledSourceLoadedGen.get(key) ?? 0, startGen));
        if (currentGen === startGen) {
          controlledCatalogFreshUntil.set(key, controlledCatalogDeadline(CONTROLLED_REREAD_MS));
        }
        const published = setCachedControlledPluginEngines(controlledDeviceId, agentDeviceId, [], false, true);
        if (!published && answersInvalidation && currentGen === startGen) publish();
      } else {
        if (!controlledCache.has(key)) {
          setCachedControlledPluginEngines(controlledDeviceId, agentDeviceId, [], false);
        }
        if (
          controlledReadGen(controlledDeviceId, agentDeviceId) === startGen
          && controlledSourceBackoffEpochOf(controlledDeviceId, agentDeviceId, key) === startBackoffEpoch
        ) {
          recordTransientFailureBackoff(controlledFailureBackoff, key);
          const checkActive = options?.isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
          if (answersInvalidation || controlledRereadAfterInFlight.has(key)
            || (checkActive() && !hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId))) {
            const retryDeadline = controlledFailureBackoff.get(key)?.retryDeadline;
            scheduleControlledRetryAfterBackoff(
              `catalog:${key}`,
              startGen,
              retryDeadline ? controlledCatalogRemainingMs(retryDeadline) : 0,
              async () => {
                if (!isMobileAuthOwnerCurrent(owner)) return;
                if (!checkActive()) return;
                if (!isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId)
                  && hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)) return;
                await loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke, options);
              },
            );
          }
        }
      }
    })
    .finally(() => {
      if (controlledInFlight.get(key) === run) {
        controlledInFlight.delete(key);
        const checkActive = options?.isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
        if (
          controlledRereadAfterInFlight.delete(key)
          && isOwnerAndRelayCurrent()
          && checkActive()
        ) {
          scheduleTrailingRead(`controlled:${key}`, () => {
            const forceReread = controlledForceRereadAfterInFlight.delete(key);
            enqueueControlledRetry(`catalog:${key}`, async () => {
              if (
                isOwnerAndRelayCurrent()
                && checkActive()
                && !hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)
              ) {
                await loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke,
                  forceReread ? { ...options, force: true } : options);
              }
            });
          });
        }
      }
    });
  controlledInFlight.set(key, run);
  return run;
}

export function prefetchControlledPluginEngineIcons(
  controlledDeviceId: string,
  agentDeviceId: string,
  invoke: RemoteInvoke,
  options?: { isActive?: () => boolean; onlyStale?: boolean },
): Promise<void> {
  if (options?.onlyStale) {
    return isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId)
      ? loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke, options)
      : Promise.resolve();
  }
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  return Boolean(controlledCache.get(key)?.engines.length)
    && !isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId)
    ? Promise.resolve()
    : loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke, options);
}

export function loadControlledPluginEngineLocations(
  controlledDeviceId: string,
  invoke: RemoteInvoke,
  force = false,
  isActive?: () => boolean,
): Promise<ControlledPluginEngineLocation[]> {
  ensureOwnerSubscription();
  const owner = getMobileAuthOwner();
  if (!owner.accountId || !controlledDeviceId || isSharedTaskPeer(controlledDeviceId)) {
    return Promise.resolve([]);
  }
  const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
  const isOwnerAndRelayCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;
  const existing = controlledLocationsInFlight.get(controlledDeviceId);
  if (existing) {
    if (isControlledLocationsCacheStale(controlledDeviceId)) {
      controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
    }
    return existing;
  }
  const stale = isControlledLocationsCacheStale(controlledDeviceId);
  if (!force && isControlledCatalogWindowOpen(controlledLocationsFailureBackoff.get(controlledDeviceId)?.retryDeadline)) {
    return Promise.resolve(controlledLocationsCache.get(controlledDeviceId) ?? []);
  }
  if (!force && !stale && controlledLocationsCache.has(controlledDeviceId) && isControlledCatalogWindowOpen(controlledLocationsFreshUntil.get(controlledDeviceId))) {
    return Promise.resolve(controlledLocationsCache.get(controlledDeviceId) ?? []);
  }
  const startGen = controlledLocationsReadGen(controlledDeviceId);
  const startBackoffEpoch = controlledLocationsBackoffEpochOf(controlledDeviceId);
  const startSourceReadGens = snapshotControlledSourceReadGens(controlledDeviceId);
  const run = invoke<unknown>(controlledDeviceId, 'maker:model-catalog:read', [{ op: 'locations' }])
    .then((raw) => {
      if (!isOwnerAndRelayCurrent()) return [];
      unsettledControlledLocations.delete(controlledDeviceId);
      controlledLocationsFailureBackoff.delete(controlledDeviceId);
      clearControlledRetry(`locations:${controlledDeviceId}`);
      const parsed = parseControlledModelLocations(controlledDeviceId, raw);
      const complete = !(
        raw && typeof raw === 'object' && !Array.isArray(raw)
        && (raw as { status?: unknown }).status === 'degraded'
      );
      const currentGen = controlledLocationsReadGen(controlledDeviceId);
      controlledLocationsLoadedGen.set(controlledDeviceId, Math.max(controlledLocationsLoadedGen.get(controlledDeviceId) ?? 0, startGen));
      if (currentGen === startGen) controlledLocationsFreshUntil.set(controlledDeviceId, controlledCatalogDeadline(CONTROLLED_REREAD_MS));
      const previous = controlledLocationsCache.get(controlledDeviceId);
      const changed = !previous || JSON.stringify(previous) !== JSON.stringify(parsed);
      if (changed) controlledLocationsCache.set(controlledDeviceId, parsed);
      if (canUseColdStartPluginEngines()) {
        putColdStartValue('controlledPluginLocations', controlledDeviceId, parsed);
      }
      const presentIds = new Set(parsed.map((loc) => loc.agentDeviceId));
      const previousIds = new Set((previous ?? []).map((loc) => loc.agentDeviceId));
      const refreshed = complete && previous
        ? refreshReappearedControlledCatalogs(controlledDeviceId, presentIds, previousIds)
        : false;
      const evicted = complete
        ? evictMissingControlledCatalogs(controlledDeviceId, presentIds, startSourceReadGens)
        : false;
      if (changed || evicted || refreshed) publish();
      return parsed;
    })
    .catch((error: unknown) => {
      if (!isOwnerAndRelayCurrent()) return [];
      if (shouldEvictControlledCatalogError(error)) {
        unsettledControlledLocations.delete(controlledDeviceId);
        controlledLocationsFailureBackoff.delete(controlledDeviceId);
        clearControlledRetry(`locations:${controlledDeviceId}`);
        if (controlledLocationsReadGen(controlledDeviceId) === startGen) {
          controlledLocationsFreshUntil.set(controlledDeviceId, controlledCatalogDeadline(CONTROLLED_REREAD_MS));
        }
        const previous = controlledLocationsCache.get(controlledDeviceId);
        const changed = !previous || previous.length > 0;
        controlledLocationsCache.set(controlledDeviceId, []);
        if (canUseColdStartPluginEngines()) {
          putColdStartValue('controlledPluginLocations', controlledDeviceId, []);
        }
        const evicted = evictMissingControlledCatalogs(controlledDeviceId, new Set(), startSourceReadGens);
        if (changed || evicted) publish();
        return [];
      }
      if (!controlledLocationsCache.has(controlledDeviceId)) {
        controlledLocationsCache.set(controlledDeviceId, []);
      }
      unsettledControlledLocations.add(controlledDeviceId);
      if (
        controlledLocationsReadGen(controlledDeviceId) === startGen
        && controlledLocationsBackoffEpochOf(controlledDeviceId) === startBackoffEpoch
      ) {
        recordTransientFailureBackoff(controlledLocationsFailureBackoff, controlledDeviceId);
        if (isControlledLocationsCacheStale(controlledDeviceId) || unsettledControlledLocations.has(controlledDeviceId)) {
          const retryDeadline = controlledLocationsFailureBackoff.get(controlledDeviceId)?.retryDeadline;
          scheduleControlledRetryAfterBackoff(
            `locations:${controlledDeviceId}`,
            startGen,
            retryDeadline ? controlledCatalogRemainingMs(retryDeadline) : 0,
            async () => {
              if (!isMobileAuthOwnerCurrent(owner)) return;
              const checkActive = isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
              if (!checkActive()) return;
              if (!isControlledLocationsCacheStale(controlledDeviceId)
                && !unsettledControlledLocations.has(controlledDeviceId)) return;
              await loadControlledPluginEngineLocations(controlledDeviceId, invoke, true, isActive);
              if (!isMobileAuthOwnerCurrent(owner)) return;
              controlledNotifyVersion.set(
                controlledDeviceId,
                (controlledNotifyVersion.get(controlledDeviceId) ?? 0) + 1,
              );
              for (const listener of invalidationListeners) listener();
            },
          );
        }
      }
      return controlledLocationsCache.get(controlledDeviceId) ?? [];
    })
    .finally(() => {
      if (controlledLocationsInFlight.get(controlledDeviceId) === run) {
        controlledLocationsInFlight.delete(controlledDeviceId);
        const checkActive = isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
        if (
          controlledLocationsRereadAfterInFlight.delete(controlledDeviceId)
          && isOwnerAndRelayCurrent()
          && checkActive()
        ) {
          scheduleTrailingRead(`locations:${controlledDeviceId}`, () => {
            if (
              !isOwnerAndRelayCurrent()
              || !checkActive()
              || (!isControlledLocationsCacheStale(controlledDeviceId)
                && !unsettledControlledLocations.has(controlledDeviceId))
            ) return;
            void loadControlledPluginEngineLocations(controlledDeviceId, invoke, false, isActive).then((nextLocs) => {
              if (!isOwnerAndRelayCurrent()) return;
              controlledNotifyVersion.set(
                controlledDeviceId,
                (controlledNotifyVersion.get(controlledDeviceId) ?? 0) + 1,
              );
              for (const listener of invalidationListeners) listener();
            });
          });
        }
      }
    });
  controlledLocationsInFlight.set(controlledDeviceId, run);
  return run;
}

function publish(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function sameEngines(a: readonly MobilePluginEngine[], b: readonly MobilePluginEngine[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const pluginUsageReader = createPluginHarnessUsageReader();

export function setCachedPluginEngines(deviceId: string, engines: MobilePluginEngine[], supported: boolean): boolean {
  ensureOwnerSubscription();
  const previous = cache.get(deviceId);
  if (previous && previous.supported === supported && sameEngines(previous.engines, engines)) return false;
  const reporting = supported ? engines : [];
  pluginUsageReader.retainReportingEngines(getMobileAuthOwner(), deviceId, reporting);
  retainCachedPluginEngineUsage(deviceId, reporting);
  cache.set(deviceId, { engines: engines.length ? engines : EMPTY_ENGINES, supported });
  if (canUseColdStartPluginEngines()) {
    putColdStartValue('pluginEngines', deviceId, { supported, engines });
  }
  publish();
  return true;
}

export function getCachedPluginEngines(deviceId: string | null | undefined): readonly MobilePluginEngine[] {
  if (!deviceId) return EMPTY_ENGINES;
  const live = cache.get(deviceId);
  if (live) return live.engines;
  if (!canUseColdStartPluginEngines()) return EMPTY_ENGINES;
  const disk = getColdStartValue('pluginEngines', deviceId);
  return disk ? hydrateDiskPluginEngines(disk.engines) : EMPTY_ENGINES;
}

export function hasCachedPluginEngineCatalogue(deviceId: string | null | undefined): boolean {
  return !!deviceId && cache.has(deviceId);
}

export function hasSettledPluginEngineCatalogue(deviceId: string | null | undefined): boolean {
  return !!deviceId && cache.get(deviceId)?.supported === true && !isPluginEngineCacheStale(deviceId);
}

export function pluginEngineReportsUsage(
  engine: Pick<MobilePluginEngine, 'providerId' | 'reportsUsage' | 'deviceId'>,
): boolean {
  if (engine.reportsUsage === true) return true;
  if (!engine.deviceId || isProviderShareAgentDeviceId(engine.deviceId) || isSharedTaskPeer(engine.deviceId)) {
    return false;
  }
  return findPluginEngine(getCachedPluginEngines(engine.deviceId), engine.providerId)?.reportsUsage === true;
}

export function usePluginEngineCacheVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

function subscribeInvalidations(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

export function usePluginEngineInvalidationVersion(deviceId: string | null | undefined): number {
  const getSnapshot = useCallback(
    () => (deviceId ? deviceNotifyVersion.get(deviceId) ?? 0 : 0),
    [deviceId],
  );
  return useSyncExternalStore(subscribeInvalidations, getSnapshot, getSnapshot);
}

export function useControlledPluginEngineInvalidationVersion(controlledDeviceId: string | null | undefined): number {
  const getSnapshot = useCallback(
    () => (controlledDeviceId ? controlledNotifyVersion.get(controlledDeviceId) ?? 0 : 0),
    [controlledDeviceId],
  );
  return useSyncExternalStore(subscribeInvalidations, getSnapshot, getSnapshot);
}

export function usePluginEnginesInvalidationSignature(
  localDeviceIds: readonly string[],
  remoteHostDeviceIds: readonly string[],
): string {
  const localKey = localDeviceIds.join('\n');
  const remoteKey = remoteHostDeviceIds.join('\n');
  const getSnapshot = useCallback(() => {
    const locals = localKey
      ? localKey.split('\n').map((id) => `${deviceNotifyVersion.get(id) ?? 0}`).join(',')
      : '';
    const remotes = remoteKey
      ? remoteKey.split('\n').map((id) => `${controlledNotifyVersion.get(id) ?? 0}`).join(',')
      : '';
    return `${locals}|${remotes}`;
  }, [localKey, remoteKey]);
  return useSyncExternalStore(subscribeInvalidations, getSnapshot, getSnapshot);
}

const pendingAffectedHostsBySource = new Map<string, Set<string>>();
let mobileAppForeground = true;
const appForegroundListeners = new Set<() => void>();

export function setMobileAppForegroundForPluginEngines(
  active: boolean,
  options?: { resumedFromBackground?: boolean },
): void {
  if (mobileAppForeground === active) return;
  mobileAppForeground = active;
  if (active && options?.resumedFromBackground === true) invalidateKnownPluginEngineCataloguesForResume();
  for (const listener of appForegroundListeners) listener();
}

function invalidateKnownPluginEngineCataloguesForResume(): void {
  for (const deviceId of new Set([...cache.keys(), ...inFlight.keys(), ...staleReadRetryAttempts.keys()])) {
    pendingResumeNotifyDeviceIds.add(deviceId);
    invalidatePluginEnginesCache(deviceId, { deferNotify: true });
  }
  const controlledHostIds = new Set<string>();
  for (const key of new Set([...controlledCache.keys(), ...controlledInFlight.keys()])) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        controlledHostIds.add(pair[0]);
        pendingResumeNotifyHostIds.add(pair[0]);
        invalidateControlledPluginEnginesCache(pair[0], pair[1], { deferNotify: true });
      }
    } catch {
    }
  }
  for (const hostId of new Set([
    ...controlledHostIds,
    ...controlledLocationsCache.keys(),
    ...controlledLocationsInFlight.keys(),
  ])) {
    pendingResumeNotifyHostIds.add(hostId);
    invalidateControlledLocationsForResume(hostId);
  }
  if (pendingResumeNotifyDeviceIds.size === 0 && pendingResumeNotifyHostIds.size === 0) return;
  scheduleCoalescedInvalidationNotify('resume', () => {
    for (const deviceId of pendingResumeNotifyDeviceIds) {
      deviceNotifyVersion.set(deviceId, (deviceNotifyVersion.get(deviceId) ?? 0) + 1);
      const affectedHosts = pendingAffectedHostsBySource.get(deviceId);
      pendingAffectedHostsBySource.delete(deviceId);
      if (affectedHosts) for (const hostId of affectedHosts) pendingResumeNotifyHostIds.add(hostId);
    }
    for (const hostId of pendingResumeNotifyHostIds) {
      controlledNotifyVersion.set(hostId, (controlledNotifyVersion.get(hostId) ?? 0) + 1);
    }
    pendingResumeNotifyDeviceIds.clear();
    pendingResumeNotifyHostIds.clear();
  });
}

function useMobileAppForeground(): boolean {
  return useSyncExternalStore(
    (listener) => {
      appForegroundListeners.add(listener);
      return () => { appForegroundListeners.delete(listener); };
    },
    () => mobileAppForeground,
    () => mobileAppForeground,
  );
}

export function clearPluginEngineCache(): void {
  clearPushNotifyTimers();
  pendingAffectedHostsBySource.clear();
  deviceNotifyVersion.clear();
  controlledNotifyVersion.clear();
  lastRefreshAt.clear();
  inFlight.clear();
  deviceInvalidationGen.clear();
  deviceLoadedGen.clear();
  rereadAfterInFlight.clear();
  lastAppliedReconnectEpoch.clear();
  for (const deviceId of new Set([...staleReadRetryTimers.keys(), ...staleReadRetryAttempts.keys()])) {
    clearStaleReadRetry(deviceId);
  }
  controlledInFlight.clear();
  controlledCatalogFreshUntil.clear();
  controlledSourceInvalidationGen.clear();
  controlledSourceLoadedGen.clear();
  controlledRereadAfterInFlight.clear();
  controlledForceRereadAfterInFlight.clear();
  controlledLocationsInFlight.clear();
  controlledLocationsFreshUntil.clear();
  controlledHostInvalidationGen.clear();
  controlledLocationsInvalidationGen.clear();
  controlledLocationsLoadedGen.clear();
  controlledLocationsRereadAfterInFlight.clear();
  controlledBackoffResetEpoch += 1;
  controlledFailureBackoff.clear();
  controlledLocationsFailureBackoff.clear();
  for (const retryKey of new Set([...controlledRetryTimers.keys(), ...controlledRetryAttempts.keys()])) {
    clearControlledRetry(retryKey);
  }
  controlledDeviceBackoffEpoch.clear();
  controlledLocationsBackoffEpoch.clear();
  controlledSourceBackoffEpoch.clear();
  const hadData = cache.size > 0 || controlledCache.size > 0 || controlledLocationsCache.size > 0;
  if (!hadData) return;
  cache.clear();
  controlledCache.clear();
  controlledLocationsCache.clear();
  unsettledControlledLocations.clear();
  publish();
}

export function invalidatePluginEnginesCache(deviceId: string, options?: { deferNotify?: boolean }): void {
  if (!deviceId) return;
  deviceInvalidationGen.set(deviceId, (deviceInvalidationGen.get(deviceId) ?? 0) + 1);
  if (inFlight.has(deviceId) && !rereadAfterInFlight.has(deviceId)) {
    rereadAfterInFlight.set(deviceId, undefined);
  }
  let pendingHosts = pendingAffectedHostsBySource.get(deviceId);
  if (!pendingHosts) {
    pendingHosts = new Set<string>();
    pendingAffectedHostsBySource.set(deviceId, pendingHosts);
  }
  const controlledKeys = new Set([
    ...controlledCatalogFreshUntil.keys(),
    ...controlledCache.keys(),
    ...controlledInFlight.keys(),
    ...controlledFailureBackoff.keys(),
  ]);
  for (const key of controlledKeys) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[1] === deviceId) {
        controlledSourceInvalidationGen.set(key, (controlledSourceInvalidationGen.get(key) ?? 0) + 1);
        controlledCatalogFreshUntil.delete(key);
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
        bumpEpochMap(controlledSourceBackoffEpoch, key, candidate => controlledInFlight.has(candidate));
        pendingHosts.add(pair[0]);
        if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
      }
    } catch {
    }
  }
  if (options?.deferNotify) return;
  scheduleCoalescedInvalidationNotify(`device:${deviceId}`, () => {
    deviceNotifyVersion.set(deviceId, (deviceNotifyVersion.get(deviceId) ?? 0) + 1);
    const hosts = pendingAffectedHostsBySource.get(deviceId);
    pendingAffectedHostsBySource.delete(deviceId);
    if (hosts) {
      for (const hostId of hosts) {
        controlledNotifyVersion.set(hostId, (controlledNotifyVersion.get(hostId) ?? 0) + 1);
      }
    }
  });
}

function invalidateControlledLocationsForResume(controlledDeviceId: string): void {
  controlledLocationsInvalidationGen.set(
    controlledDeviceId,
    (controlledLocationsInvalidationGen.get(controlledDeviceId) ?? 0) + 1,
  );
  controlledLocationsFreshUntil.delete(controlledDeviceId);
  controlledLocationsFailureBackoff.delete(controlledDeviceId);
  clearControlledRetry(`locations:${controlledDeviceId}`);
  bumpEpochMap(controlledLocationsBackoffEpoch, controlledDeviceId, controlledLocationsEpochInUse);
  if (controlledLocationsInFlight.has(controlledDeviceId)) {
    controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
  }
}

export function invalidateControlledPluginEnginesCache(
  controlledDeviceId: string,
  sourceDeviceId?: string,
  options?: { deferNotify?: boolean },
): void {
  if (!controlledDeviceId) return;
  if (sourceDeviceId) {
    const key = controlledPluginEngineCacheKey(controlledDeviceId, sourceDeviceId);
    controlledSourceInvalidationGen.set(key, (controlledSourceInvalidationGen.get(key) ?? 0) + 1);
    controlledCatalogFreshUntil.delete(key);
    controlledFailureBackoff.delete(key);
    clearControlledRetry(`catalog:${key}`);
    bumpEpochMap(controlledSourceBackoffEpoch, key, candidate => controlledInFlight.has(candidate));
    if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
    const knownLocations = controlledLocationsCache.get(controlledDeviceId);
    if (!knownLocations || !knownLocations.some((loc) => loc.agentDeviceId === sourceDeviceId)) {
      controlledLocationsInvalidationGen.set(
        controlledDeviceId,
        (controlledLocationsInvalidationGen.get(controlledDeviceId) ?? 0) + 1,
      );
      controlledLocationsFreshUntil.delete(controlledDeviceId);
      controlledLocationsFailureBackoff.delete(controlledDeviceId);
      clearControlledRetry(`locations:${controlledDeviceId}`);
      bumpEpochMap(controlledLocationsBackoffEpoch, controlledDeviceId, controlledLocationsEpochInUse);
      if (controlledLocationsInFlight.has(controlledDeviceId)) {
        controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
      }
    }
    if (!options?.deferNotify) {
      scheduleCoalescedInvalidationNotify(`controlled:${controlledDeviceId}`, () => {
        controlledNotifyVersion.set(controlledDeviceId, (controlledNotifyVersion.get(controlledDeviceId) ?? 0) + 1);
      });
    }
    return;
  }
  controlledHostInvalidationGen.set(
    controlledDeviceId,
    (controlledHostInvalidationGen.get(controlledDeviceId) ?? 0) + 1,
  );
  controlledLocationsFreshUntil.delete(controlledDeviceId);
  controlledLocationsFailureBackoff.delete(controlledDeviceId);
  clearControlledRetry(`locations:${controlledDeviceId}`);
  bumpEpochMap(controlledLocationsBackoffEpoch, controlledDeviceId, controlledLocationsEpochInUse);
  if (controlledLocationsInFlight.has(controlledDeviceId)) {
    controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
  }
  const controlledKeys = new Set([
    ...controlledCatalogFreshUntil.keys(),
    ...controlledCache.keys(),
    ...controlledInFlight.keys(),
    ...controlledFailureBackoff.keys(),
  ]);
  for (const key of controlledKeys) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && pair.length === 2 && pair[0] === controlledDeviceId) {
        controlledCatalogFreshUntil.delete(key);
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
        bumpEpochMap(controlledSourceBackoffEpoch, key, candidate => controlledInFlight.has(candidate));
        if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
      }
    } catch {
    }
  }
  if (options?.deferNotify) return;
  scheduleCoalescedInvalidationNotify(`controlled:${controlledDeviceId}`, () => {
    controlledNotifyVersion.set(controlledDeviceId, (controlledNotifyVersion.get(controlledDeviceId) ?? 0) + 1);
  });
}

export interface PluginEngineReader {
  listPluginEngines(): Promise<MobilePluginEngine[]>;
  refreshPluginEngines(): Promise<void>;
}

export function loadPluginEngines(
  deviceId: string,
  reader: PluginEngineReader,
  options?: { isActive?: () => boolean },
): Promise<void> {
  ensureOwnerSubscription();
  const owner = getMobileAuthOwner();
  if (!owner.accountId) return Promise.resolve();
  const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
  const isOwnerAndRelayCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;
  const existing = inFlight.get(deviceId);
  if (existing) return existing;
  const startGen = deviceInvalidationGen.get(deviceId) ?? 0;
  const answersInvalidation = startGen > (deviceLoadedGen.get(deviceId) ?? 0);
  const run = reader.listPluginEngines()
    .then((engines) => {
      if (!isOwnerAndRelayCurrent()) return;
      clearStaleReadRetry(deviceId);
      deviceLoadedGen.set(deviceId, Math.max(deviceLoadedGen.get(deviceId) ?? 0, startGen));
      const published = setCachedPluginEngines(deviceId, engines, true);
      if (!published && answersInvalidation && (deviceInvalidationGen.get(deviceId) ?? 0) === startGen) publish();
    })
    .catch(() => {
      if (
        isOwnerAndRelayCurrent()
        && !cache.has(deviceId)
        && !(canUseColdStartPluginEngines() && getColdStartValue('pluginEngines', deviceId))
      ) {
        setCachedPluginEngines(deviceId, [], false);
      }
      const checkActive = options?.isActive ?? (() => hasActiveDeviceReader(deviceId));
      if (isMobileAuthOwnerCurrent(owner)
        && (answersInvalidation || (!hasSettledPluginEngineCatalogue(deviceId) && checkActive()))) {
        scheduleStaleReadRetry(deviceId, reader, options);
      }
    })
    .finally(() => {
      if (inFlight.get(deviceId) === run) {
        inFlight.delete(deviceId);
        const checkActive = options?.isActive ?? (() => hasActiveDeviceReader(deviceId));
        if (rereadAfterInFlight.has(deviceId)) {
          const trailingReader = rereadAfterInFlight.get(deviceId) ?? reader;
          rereadAfterInFlight.delete(deviceId);
          if (isOwnerAndRelayCurrent() && checkActive()) {
            scheduleTrailingRead(`device:${deviceId}`, () => {
              if (
                isOwnerAndRelayCurrent()
                && checkActive()
                && isPluginEngineCacheStale(deviceId)
              ) {
                void loadPluginEngines(deviceId, trailingReader, options);
              }
            });
          }
        }
      }
    });
  inFlight.set(deviceId, run);
  return run;
}

export function prefetchPluginEngineIcons(
  deviceId: string,
  reader: PluginEngineReader,
  options?: { isActive?: () => boolean; onlyStale?: boolean },
): Promise<void> {
  if (options?.onlyStale) {
    return isPluginEngineCacheStale(deviceId)
      ? loadPluginEngines(deviceId, reader, options)
      : Promise.resolve();
  }
  return Boolean(cache.get(deviceId)?.engines.length) && !isPluginEngineCacheStale(deviceId)
    ? Promise.resolve()
    : loadPluginEngines(deviceId, reader, options);
}

const REFRESH_REREAD_DELAY_MS = 2500;
const lastRefreshAt = new Map<string, number>();
const REFRESH_MIN_INTERVAL_MS = 60_000;
let ownerSubscribed = false;
function ensureOwnerSubscription(): void {
  if (ownerSubscribed) return;
  ownerSubscribed = true;
  subscribeMobileAuthOwner(() => {
    clearPluginEngineCache();
    pluginUsageReader.invalidate(getMobileAuthOwner());
  });
  subscribeSelfHostedRelayRoute(() => {
    clearPluginEngineCache();
    pluginUsageReader.invalidate(getMobileAuthOwner());
  });
  subscribeColdStart(() => publish());
}

export function refreshPluginEnginesForPicker(
  deviceId: string,
  reader: PluginEngineReader,
  now = Date.now(),
  options?: { isActive?: () => boolean },
): void {
  ensureOwnerSubscription();
  const owner = getMobileAuthOwner();
  const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
  const isOwnerAndRelayCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;
  void loadPluginEngines(deviceId, reader, options).then(() => {
    if (
      !isOwnerAndRelayCurrent()
      || !(options?.isActive?.() ?? true)
      || !cache.get(deviceId)?.engines.length
    ) return;
    const last = lastRefreshAt.get(deviceId) ?? 0;
    if (now - last < REFRESH_MIN_INTERVAL_MS) return;
    lastRefreshAt.set(deviceId, now);
    void reader.refreshPluginEngines().catch(() => undefined);
    setTimeout(() => {
      if (isOwnerAndRelayCurrent() && (options?.isActive?.() ?? true)) {
        void loadPluginEngines(deviceId, reader, options);
      }
    }, REFRESH_REREAD_DELAY_MS);
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getVersion(): number {
  return version;
}

export function usePluginEngineUsageSupport(deviceId: string, providerId: string | null | undefined) {
  ensureOwnerSubscription();
  const snapshot = () => {
    if (!providerId) return undefined;
    const entry = cache.get(deviceId);
    if (entry) {
      if (!entry.supported) return undefined;
      return findPluginEngine(entry.engines, providerId)?.reportsUsage === true;
    }
    if (!canUseColdStartPluginEngines()) return undefined;
    const disk = getColdStartValue('pluginEngines', deviceId);
    if (!disk?.supported) return undefined;
    return findPluginEngine(disk.engines, providerId)?.reportsUsage === true;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function usePluginEngines(
  reader: PluginEngineReader | null,
  deviceId: string | null | undefined,
  enabled: boolean,
  pushRefreshActive: boolean,
  connectionEpoch?: number,
): { engines: readonly MobilePluginEngine[]; refresh(): void } {
  ensureOwnerSubscription();
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const currentInvalidationVersion = usePluginEngineInvalidationVersion(deviceId);
  const appForeground = useMobileAppForeground();
  const active = enabled && !!deviceId && !!reader;
  const visible = active && pushRefreshActive && appForeground;
  const lastFetchedConnectionRef = useRef<{ deviceId: string; epoch: number | undefined } | null>(null);
  useEffect(() => {
    if (!visible) return;
    return retainActivePluginEngineReader(deviceId!);
  }, [visible, deviceId]);
  useEffect(() => {
    if (!visible) return;
    const prev = lastFetchedConnectionRef.current;
    const reconnected =
      prev !== null
      && prev.deviceId === deviceId
      && prev.epoch !== undefined
      && connectionEpoch !== undefined
      && prev.epoch !== connectionEpoch;
    lastFetchedConnectionRef.current = { deviceId: deviceId!, epoch: connectionEpoch };
    if (reconnected && connectionEpoch !== undefined && lastAppliedReconnectEpoch.get(deviceId!) !== connectionEpoch) {
      lastAppliedReconnectEpoch.set(deviceId!, connectionEpoch);
      deviceInvalidationGen.set(deviceId!, (deviceInvalidationGen.get(deviceId!) ?? 0) + 1);
      if (inFlight.has(deviceId!)) {
        rereadAfterInFlight.set(deviceId!, reader!);
        return;
      }
    }
    if (!reconnected && cache.get(deviceId!)?.supported === true && !isPluginEngineCacheStale(deviceId!)) return;
    void loadPluginEngines(deviceId!, reader!, { isActive: () => hasActiveDeviceReader(deviceId!) });
  }, [visible, deviceId, reader, currentInvalidationVersion, connectionEpoch]);
  const refresh = useCallback(() => {
    if (visible) {
      refreshPluginEnginesForPicker(deviceId!, reader!, Date.now(), {
        isActive: () => hasActiveDeviceReader(deviceId!),
      });
    }
  }, [visible, deviceId, reader]);
  return { engines: active ? getCachedPluginEngines(deviceId) : EMPTY_ENGINES, refresh };
}

export const CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY = 2;

export function useControlledRemotePluginEngines(input: {
  controlledDeviceId: string | null | undefined;
  enabled: boolean;
  pushRefreshActive: boolean;
  discoverAll?: boolean;
  pickerOpen?: boolean;
  refreshOnDiscoveryOpen?: boolean;
  invoke: RemoteInvoke | null;
  remoteCatalogs?: readonly RemoteAgentCatalog[];
  keepDeviceIds?: readonly string[];
  connectionEpoch?: number;
}): {
  engines: readonly MobilePluginEngine[];
  settled: boolean;
  refresh(): void;
} {
  const snapshotVersion = useSyncExternalStore(subscribe, getVersion, getVersion);
  const controlledDeviceId = input.controlledDeviceId || '';
  const currentInvalidationVersion = useControlledPluginEngineInvalidationVersion(controlledDeviceId);
  const appForeground = useMobileAppForeground();
  const active = input.enabled && !!controlledDeviceId && !!input.invoke && !isSharedTaskPeer(controlledDeviceId);
  const visible = active && input.pushRefreshActive !== false && appForeground;
  const discoverAll = input.discoverAll === true;
  const keepKey = (input.keepDeviceIds ?? []).filter(Boolean).join('\n');
  const expectedSettledKey = `${controlledBackoffResetEpoch}\u0000${controlledDeviceId}\u0000${currentInvalidationVersion}\u0000${keepKey}\u0000${discoverAll ? '1' : '0'}`;
  const expectedSettledKeyRef = useRef(expectedSettledKey);
  expectedSettledKeyRef.current = expectedSettledKey;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const allTargetsCached = useMemo(() => {
    if (!active) return true;
    if (discoverAll && !controlledLocationsCache.has(controlledDeviceId)) return false;
    const locations = discoverAll ? (controlledLocationsCache.get(controlledDeviceId) ?? []) : [];
    const keepIds = keepKey ? keepKey.split('\n') : [];
    const targetIds = new Set<string>();
    for (const loc of locations) targetIds.add(loc.agentDeviceId);
    for (const id of keepIds) {
      if (id && id !== controlledDeviceId) targetIds.add(id);
    }
    for (const id of targetIds) {
      if (!controlledCache.has(controlledPluginEngineCacheKey(controlledDeviceId, id))) return false;
    }
    return true;
  }, [active, controlledDeviceId, discoverAll, keepKey, snapshotVersion]);
  const locationsSettled = allTargetsCached || settledKey === expectedSettledKey;
  const remoteCatalogsRef = useRef(input.remoteCatalogs);
  remoteCatalogsRef.current = input.remoteCatalogs;

  useEffect(() => {
    if (!visible) return;
    return retainActiveControlledPluginEngineReader(controlledDeviceId);
  }, [visible, controlledDeviceId]);

  const fetchAll = useCallback((
    force: boolean,
    isActive?: () => boolean,
    onlyStale = false,
  ) => {
    if (!active || !input.invoke) return;
    const invoke = input.invoke;
    const keepIds = keepKey ? keepKey.split('\n') : [];
    const loadSources = async () => {
      const settledAtStart = expectedSettledKeyRef.current;
      const shouldReadLocations = discoverAll
        && (!onlyStale || !controlledLocationsCache.has(controlledDeviceId)
          || isControlledLocationsCacheStale(controlledDeviceId)
          || unsettledControlledLocations.has(controlledDeviceId));
      const locations = shouldReadLocations
        ? await loadControlledPluginEngineLocations(controlledDeviceId, invoke, force, isActive)
        : (controlledLocationsCache.get(controlledDeviceId) ?? []);
      if (isActive && !isActive()) return;
      const targets = new Map<string, ControlledPluginEngineLocation>();
      if (discoverAll) {
        for (const loc of locations) targets.set(loc.agentDeviceId, loc);
      }
      for (const id of keepIds) {
        if (id && id !== controlledDeviceId && !targets.has(id)) {
          const fromLoc = locations.find((loc) => loc.agentDeviceId === id);
          const fromCatalog = remoteCatalogsRef.current?.find((c) => c.deviceId === id);
          targets.set(id, fromLoc ?? {
            agentDeviceId: id,
            name: fromCatalog?.name ?? id,
            ...(fromCatalog?.favoriteSource ? { favoriteSource: fromCatalog.favoriteSource } : {}),
          });
        }
      }
      const toRead = onlyStale
        ? [...targets.values()].filter((loc) => {
          const key = controlledPluginEngineCacheKey(controlledDeviceId, loc.agentDeviceId);
          const entry = controlledCache.get(key);
          return !entry
            || (entry.supported !== true && entry.settledUnavailable !== true)
            || isControlledPluginEngineCacheStale(controlledDeviceId, loc.agentDeviceId);
        })
        : [...targets.values()];
      const keepSet = new Set(keepIds);
      const readPriority = (loc: ControlledPluginEngineLocation): number => {
        if (keepSet.has(loc.agentDeviceId)) return 0;
        if (unresponsiveDevicesStore.has(loc.agentDeviceId)) return 2;
        return 1;
      };
      toRead.sort((a, b) => readPriority(a) - readPriority(b));
      let cursor = 0;
      const worker = async () => {
        while (!isActive || isActive()) {
          const index = cursor++;
          if (index >= toRead.length) return;
          const loc = toRead[index]!;
          await loadControlledPluginEngines(controlledDeviceId, loc.agentDeviceId, invoke, {
            force,
            deviceName: loc.name,
            favoriteSource: loc.favoriteSource,
            isActive,
          });
        }
      };
      const workerCount = Math.min(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY, toRead.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if ((!isActive || isActive()) && expectedSettledKeyRef.current === settledAtStart) {
        setSettledKey(settledAtStart);
      }
    };
    void loadSources();
  }, [active, controlledDeviceId, discoverAll, input.invoke, keepKey]);

  const lastInvalidationVersionRef = useRef(currentInvalidationVersion);
  const openDiscoveryDevice = useRef<string | null>(null);
  const openDiscoveryWasAll = useRef(false);
  const prevConnectionRef = useRef<{ deviceId: string; epoch: number | undefined }>({
    deviceId: controlledDeviceId,
    epoch: input.connectionEpoch,
  });
  useEffect(() => {
    const prev = prevConnectionRef.current;
    const reconnected =
      !!controlledDeviceId
      && prev.deviceId === controlledDeviceId
      && prev.epoch !== undefined
      && input.connectionEpoch !== undefined
      && prev.epoch !== input.connectionEpoch;
    prevConnectionRef.current = { deviceId: controlledDeviceId, epoch: input.connectionEpoch };
    if (reconnected) {
      resetControlledPluginEnginesBackoff(controlledDeviceId);
    }
    const refreshOpen = input.pickerOpen ?? discoverAll;
    const openingDevice = visible && refreshOpen && input.refreshOnDiscoveryOpen ? controlledDeviceId : null;
    const upgradingToDiscovery = discoverAll && !openDiscoveryWasAll.current;
    const force = openingDevice !== null && (openingDevice !== openDiscoveryDevice.current || upgradingToDiscovery);
    openDiscoveryDevice.current = openingDevice;
    openDiscoveryWasAll.current = openingDevice !== null && discoverAll;
    if (!visible) return;
    fetchAll(force, () => hasActiveControlledReader(controlledDeviceId), false);
    lastInvalidationVersionRef.current = currentInvalidationVersion;
  }, [visible, controlledDeviceId, fetchAll, input.connectionEpoch, discoverAll, input.pickerOpen, input.refreshOnDiscoveryOpen]);

  useEffect(() => {
    if (!visible) return;
    if (currentInvalidationVersion === lastInvalidationVersionRef.current) return;
    lastInvalidationVersionRef.current = currentInvalidationVersion;
    fetchAll(false, () => hasActiveControlledReader(controlledDeviceId), true);
  }, [visible, controlledDeviceId, fetchAll, currentInvalidationVersion]);

  const refresh = useCallback(() => {
    if (visible) fetchAll(true, () => hasActiveControlledReader(controlledDeviceId));
  }, [visible, controlledDeviceId, fetchAll]);

  const engines = useMemo(() => {
    ensureOwnerSubscription();
    if (!active) return EMPTY_ENGINES;
    const locations = controlledLocationsCache.get(controlledDeviceId) ?? diskControlledLocations(controlledDeviceId) ?? [];
    const keepIds = keepKey ? keepKey.split('\n') : [];
    const catalogByDevice = new Map((input.remoteCatalogs ?? []).map((c) => [c.deviceId, c]));
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const loc of locations) {
      if (!seen.has(loc.agentDeviceId)) {
        seen.add(loc.agentDeviceId);
        orderedIds.push(loc.agentDeviceId);
      }
    }
    for (const id of keepIds) {
      if (id && id !== controlledDeviceId && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    const locById = new Map(locations.map((loc) => [loc.agentDeviceId, loc]));
    const list: MobilePluginEngine[] = [];
    for (const agentDeviceId of orderedIds) {
      const cached = getCachedControlledPluginEngines(controlledDeviceId, agentDeviceId);
      if (cached.length === 0) continue;
      const catalog = catalogByDevice.get(agentDeviceId);
      const kept = keepIds.includes(agentDeviceId);
      if (catalog?.offline && !kept) continue;
      const loc = locById.get(agentDeviceId);
      const displayName = catalog?.name || loc?.name || agentDeviceId;
      const favoriteSource = catalog?.favoriteSource ?? loc?.favoriteSource;
      for (const engine of cached) {
        list.push({
          ...engine,
          deviceId: agentDeviceId,
          deviceName: displayName,
          ...(favoriteSource ? { favoriteSource } : {}),
        });
      }
    }
    return list;
  }, [active, controlledDeviceId, keepKey, input.remoteCatalogs, snapshotVersion]);

  return { engines, settled: !active || locationsSettled, refresh };
}

export function usePluginEngineFor(
  deviceId: string | null | undefined,
  providerId: string | null | undefined,
  agentDeviceId?: string | null,
): MobilePluginEngine | null {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return resolveCachedPluginEngine(deviceId, providerId, agentDeviceId);
}

export function resolveCachedPluginEngine(
  deviceId: string | null | undefined,
  providerId: string | null | undefined,
  agentDeviceId?: string | null,
): MobilePluginEngine | null {
  if (agentDeviceId && deviceId && agentDeviceId !== deviceId) {
    const controlled = findPluginEngine(
      getCachedControlledPluginEngines(deviceId, agentDeviceId),
      providerId,
      agentDeviceId,
    );
    if (controlled) return controlled;
    if (!isProviderShareAgentDeviceId(agentDeviceId)) {
      return findPluginEngine(getCachedPluginEngines(agentDeviceId), providerId);
    }
    return null;
  }
  return findPluginEngine(getCachedPluginEngines(deviceId), providerId);
}
