/**
 * 插件提供的执行引擎(Desktop docs/plans/acp-plugin-bridge.md)在手机上的视图与规则。
 *
 * 引擎只在装了插件的那台电脑上运行：手机经 device-link 的 `maker:list-plugin-engines` 读那台的引擎
 * 列表(名称、图标、模型、思考深度、工作模式)，在那台新建任务或把任务换到 / 换出插件引擎。
 * 插件引擎任务存为 `agent_kind = 'acp'`、`providerId = acp-plugin:<插件>:<引擎>`。
 *
 * 规则与 Desktop 相同：
 * - 只在被控电脑本机运行：SSH、Agent 在另一台电脑、协同、IM、伙伴、定时、共享任务不提供。
 * - 模型是引擎自己的取值，`default` = 让引擎自己选；思考深度只认该模型列出的档位；没有 Fast、计划模式。
 * - 权限模式取引擎提供的那几档，否则用该引擎的默认档(新任务起始档)。
 * - 旧电脑不认识这个 channel(CHANNEL_NOT_ALLOWED)时按「没有插件引擎」处理，手机不会发出 'acp'。
 *
 * 列表按电脑缓存在内存里：打开模型选择器时读一次并请那台的插件重新上报模型，不轮询。
 */
import {
  GOOGLE_GEMINI_MARK_DATA_URL,
  isAntigravityEngine,
  normalizeAntigravityProviderName,
} from '@cindy/maker-shared/branding';
import {
  isSharedTaskPeer,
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
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import type { RemoteAgentCatalog } from './remoteAgentCatalogs';
import type { MobileModelFavorite } from './unifiedMobileModels';

export const PLUGIN_ENGINE_AGENT_KIND = 'acp' as const;
export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';
/** 让引擎自己选模型的取值(引擎还没上报模型前只有这一项)。 */
export const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';
/** 插件引擎可声明的思考深度(Cindy 档位 id，低 → 高)。 */
export const PLUGIN_ENGINE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PluginEngineEffort = (typeof PLUGIN_ENGINE_EFFORTS)[number];

export interface MobilePluginEngineModel {
  id: string;
  displayName: string;
  description?: string;
  efforts: PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
}

export interface MobilePluginEngine {
  key: string;
  reportsUsage?: true;
  /** 任务的 providerId：`acp-plugin:<key>`。 */
  providerId: string;
  ghostId?: string;
  name: string;
  harnessBrand?: 'antigravity';
  description?: string;
  /** 插件图标(data URL)；缺省 = 通用引擎标识。 */
  iconDataUrl?: string;
  availability: { state: 'available' | 'unavailable' | 'unknown'; message?: string };
  /**
   * 用户在那台电脑的「设置 → 模型供应商」里把它从模型选择器中隐藏了：选择器不再列出，已经在用它的任务
   * 照常显示名字、图标和用量。旧电脑不带这个字段。用户在那里停用的引擎由那台电脑报成 unavailable。
   */
  hidden?: true;
  defaultModelAllowed?: false;
  /** Whether the owning computer opened this engine for remote use / sharing. */
  remoteUse?: { supported: boolean; enabled: boolean; shareSupported?: boolean };
  /** Execution computer or share (`share:<shareId>`) when this engine runs outside the task computer. */
  deviceId?: string;
  /** Display name of the remote computer or share. */
  deviceName?: string;
  /** Favorite identity supplied by the task computer for a shared plugin engine. */
  favoriteSource?: ProviderShareFavoriteSource;
  /** Account-pool parent provider key when this engine is a split-out account entry. */
  accountProviderOf?: string;
  /** Host-routed plugin harness capability: pairs with Cindy's own providers over local model proxy. */
  hostModelRouting?: {
    protocols: ('openai-responses' | 'openai-chat' | 'anthropic-messages')[];
    providers?: string[];
  };
  /**
   * True when the harness declared host model routing, even while unavailable.
   */
  hostModelRoutingDeclared?: true;
  standaloneProvider?: true;
  /** True when the engine manages its own sign-in accounts (e.g. Antigravity / Google Gemini). */
  hasAccounts?: true;
  models: MobilePluginEngineModel[];
  permissionModes: { id: string; displayName: string }[];
  defaultPermissionMode: string;
}

/** 已建任务下一条消息要切到的插件引擎(desktop 意图投影 targetAgentKind = 'acp')。 */
export interface MobilePluginEngineSwitchIntent {
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  providerId: string;
  model: string;
  effort?: string;
  /** Null selects the task computer. Omission keeps the current execution computer. */
  agentDeviceId?: string | null;
}

/** 选择器里选中的插件引擎行。 */
export interface MobilePluginEngineSelection {
  providerId: string;
  modelId: string;
  effort?: PluginEngineEffort;
  /** Execution computer or share id; null / undefined = task computer. */
  deviceId?: string | null;
}

/** Identity of a plugin engine choice inside one picker (same plugin can be installed on several computers). */
export function pluginEngineChoiceKey(choice: { providerId: string; deviceId?: string | null }): string {
  return choice.deviceId ? `${choice.deviceId}\n${choice.providerId}` : choice.providerId;
}

/** Whether two plugin engine selections/entries refer to the same engine on the same computer. */
export function isSamePluginEngineChoice(
  a: { providerId: string; deviceId?: string | null } | null | undefined,
  b: { providerId: string; deviceId?: string | null } | null | undefined,
): boolean {
  return !!a && !!b && a.providerId === b.providerId && (a.deviceId ?? null) === (b.deviceId ?? null);
}

/** Whether another computer's plugin engine is open for remote use right now. */
export function isPluginEngineOfferedRemotely(
  engine: Pick<MobilePluginEngine, 'availability' | 'remoteUse'>,
): boolean {
  return engine.remoteUse?.supported === true
    && engine.remoteUse.enabled === true
    && engine.availability.state !== 'unavailable';
}

/** Stable source-filter id for a local or remote plugin engine in UnifiedModelPickerSheet. */
export function pluginEngineFilterId(providerId: string, deviceId?: string | null): string {
  return deviceId ? `plugin-engine:${JSON.stringify([deviceId, providerId])}` : `plugin-engine:${providerId}`;
}

/** Whether a favorite's stored providerId refers to a local, remote, or shared plugin engine. */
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

// eslint-disable-next-line no-control-regex
const HOST_PROVIDER_ID_RE = /^[^\s\u0000-\u001f\u007f@]{1,128}$/;

/** `(<ghostId>:<harnessId>, <hostProviderId>)` → `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>`. */
export function pluginEngineHostRoutedProviderId(key: string, hostProviderId: string): string {
  return `${PLUGIN_ENGINE_PROVIDER_PREFIX}${key}@${hostProviderId}`;
}

/** `acp-plugin:<ghostId>:<harnessId>` (or `…@<hostProviderId>`) → `<ghostId>:<harnessId>`, else null. */
export function pluginEngineKeyFromProviderId(providerId: string | null | undefined): string | null {
  if (!providerId || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at >= 0) {
    const base = raw.slice(0, at);
    const hostProvider = raw.slice(at + 1);
    if (!HOST_PROVIDER_ID_RE.test(hostProvider)) return null;
    const separator = base.lastIndexOf(':');
    if (separator <= 0 || separator >= base.length - 1) return null;
    const harness = base.slice(separator + 1);
    return harness.includes('~') ? null : base;
  }
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator >= raw.length - 1) return null;
  return raw;
}

/** `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>` → `<hostProviderId>`, else null. */
export function pluginEngineHostProviderIdFromProviderId(providerId: string | null | undefined): string | null {
  if (!providerId || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at <= 0) return null;
  const base = raw.slice(0, at);
  const hostProvider = raw.slice(at + 1);
  if (!HOST_PROVIDER_ID_RE.test(hostProvider)) return null;
  const separator = base.lastIndexOf(':');
  if (separator <= 0 || separator >= base.length - 1) return null;
  const harness = base.slice(separator + 1);
  return harness.includes('~') ? null : hostProvider;
}

/** `acp-plugin:<插件>:<引擎>` (含 `@<hostProviderId>`) 才是插件引擎标识。 */
export function isPluginEngineProviderId(providerId: unknown): providerId is string {
  return typeof providerId === 'string' && pluginEngineKeyFromProviderId(providerId) !== null;
}

/** True when a plugin harness only pairs with Cindy's own model providers (no standalone catalog or accounts). */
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

/** sessions.agent_kind 是否为插件引擎任务(RemoteSession.agentKind 的类型只列内置值，运行时可能是 'acp')。 */
export function isPluginEngineSessionKind(agentKind: unknown): boolean {
  return agentKind === PLUGIN_ENGINE_AGENT_KIND;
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
  // IDs are protocol values. Apply the host's size bound without trimming or shortening them.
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

/** device-link 回包不可信：只保留认识的字段，形状不对的引擎整项丢弃。 */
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
      ? rawRouting.protocols.filter((p): p is 'openai-responses' | 'openai-chat' | 'anthropic-messages' =>
          p === 'openai-responses' || p === 'openai-chat' || p === 'anthropic-messages')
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

export function findPluginEngine(
  engines: readonly MobilePluginEngine[],
  providerId: string | null | undefined,
  deviceId?: string | null,
): MobilePluginEngine | null {
  if (!providerId) return null;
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

/** 'unknown' = 插件从没上报状态：可选，启动失败由任务自己报告(与 Desktop 相同)。 */
export function isPluginEngineSelectable(engine: Pick<MobilePluginEngine, 'availability'>): boolean {
  return engine.availability.state !== 'unavailable';
}

/** 引擎下列出的模型行：上报过的模型，或在还没上报时只有「默认模型」一项；当前选的是默认时它也保留。 */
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
  const hostRouted = pluginEngineHostProviderIdFromProviderId(selection.providerId) !== null;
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

/** 该模型实际使用的思考深度：选中的档位在它列出的档位里就用，否则用它的默认档；没有档位为 null。 */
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

/** 插件引擎任务的权限模式：按跨引擎等价规则（ask <-> default）匹配引擎提供的档位，否则安全回落到引擎默认档；引擎已不在时只保留「完全访问」。 */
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

/** 模型在该引擎下的显示名；默认项或不认识的 id 返回 undefined(调用方用本地化的「默认模型」等)。 */
export function pluginEngineModelName(
  engine: Pick<MobilePluginEngine, 'models'> | null | undefined,
  modelId: string | null | undefined,
): string | undefined {
  if (!engine || !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return undefined;
  return engine.models.find((model) => model.id === modelId)?.displayName;
}

/**
 * 新建插件引擎任务时 maker:create-session 的引擎字段(Desktop 只接受带 acp-plugin: 标识、
 * 不带远程字段的 'acp')。
 */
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

/**
 * 插件引擎任务的能力视图：主机级开关(能否切换引擎等)沿用被控电脑上报的那份，模型、思考深度与
 * 权限模式换成引擎自己的；插件引擎没有 Fast，计划模式按引擎是否声明 `plan` 档决定。
 */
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

/** desktop 意图投影里的插件引擎意图；不是插件引擎、或没有引擎标识时返回 null。 */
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

/** 任务来源是否允许在已有任务内切到 / 换出插件引擎（与 Desktop shared/pluginEngines 保持一致：除 review 外全开放）。 */
export function isPluginEngineSwitchSourceAllowed(source: string | null | undefined): boolean {
  return source !== 'review';
}

/** The pending target has priority over the saved execution location, including an explicit return home. */
export function pluginEngineExecutionDeviceId(
  currentDeviceId: string | null | undefined,
  intent: MobilePluginEngineSwitchIntent | null,
): string | null {
  return intent?.agentDeviceId === undefined ? currentDeviceId ?? null : intent.agentDeviceId;
}

// —— 模型选择器里的插件引擎分组 ——

export interface UnifiedMobilePluginEngineRow {
  key: string;
  providerId: string;
  /** Execution computer or share id when running on another computer; absent = task computer. */
  deviceId?: string;
  /** Present when running on another computer or share (renders the remote badge). */
  remoteDevice?: { deviceId: string; name: string };
  modelId: string;
  title: string;
  subtitle?: string;
  quotaLabel?: string;
  engineName?: string;
  /** 引擎不可用时插件给的说明。 */
  notice?: string;
  iconDataUrl?: string;
  /** true → 合并后的插件引擎智能路由，图标叠细线空心星角标。 */
  routed?: boolean;
  /** 这一行将使用的思考深度(没有可选档位时为 null)。 */
  effort: PluginEngineEffort | null;
  efforts: PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
  effortLabel: string;
  selected: boolean;
  disabled: boolean;
  /** 收藏区行携带原收藏记录，普通引擎行不带。 */
  favorite?: MobileModelFavorite;
}

/** One independent model pool of an engine (e.g. Antigravity's Gemini or Claude & GPT pool). */
export interface UnifiedMobilePluginEngineQuotaGroup {
  id: string;
  label: string;
  remaining: number;
  level: QuotaLevel;
  reset: string | null;
  summary: string;
  /** Calm neutral exhausted status text when a window in this pool is exhausted (replaces weekly %). */
  statusText?: string;
  accessibilityLabel: string;
}

export interface UnifiedMobilePluginEngineQuota {
  summary: string;
  /** Calm neutral exhausted status text for single-pool headers (replaces weekly %). */
  statusText?: string;
  /** Sources page label aligned with built-in sourceQuota (e.g. "7d · 95% left"). */
  sourceLabel?: string;
  remaining?: number;
  /** Upper recovery target % when a short (<=6h) window is exhausted at 0% while cycle quota remains. */
  cycleRemaining?: number;
  level: QuotaLevel;
  accessibilityLabel: string;
  /** Pool-total expiring unused % for mixed-balance multi-account plugin headers (renders QuotaLeftPie). */
  expiringLeft?: number;
  resetSoon?: boolean;
  reset?: { remaining: number; time: string; level: 'normal' | 'warn' | 'crit' };
  resetParts?: string[];
  resetDescription?: string;
  /** True when the engine meters 2+ separate model pools; `groups` then lists each pool. */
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

/**
 * Formats a plugin engine's usage snapshot into picker group header + Sources page readouts,
 * aligned with built-in subscription providers (weekly primary %, reset-soon countdown, and
 * `[countdown, remaining]` on Sources). When `focus` is supplied on a multi-pool engine, only
 * the single pool matching the active/visible models is returned so viewing Gemini never surfaces
 * unrelated Claude & GPT balances. Exhausted pools stay calm neutral (`level: 'normal'`).
 */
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
  // Separate model pools (Antigravity: Gemini vs Claude & GPT) are shown per pool, each with its
  // own weekly-first value; they are never merged into one engine-wide number.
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

/**
 * Formats per-model quota for a plugin engine row, aligned with built-in `modelQuotaLabel`
 * (prefers weekly window when present, supports explicit `models[]`, single-group, and
 * multi-group label matching like Antigravity). When any live window for the model is exhausted,
 * surfaces that exhausted window's reset countdown instead of hiding behind a healthy weekly %.
 */
export function formatPluginEngineModelQuota(
  usage: GhostHarnessUsage | null | undefined,
  modelId: string,
  now: number,
  countdown: (resetsAtSeconds: number, now: number, windowMinutes?: number | null) => string | null,
  modelName?: string | null,
  exhaustedLabel?: string,
): string | null {
  if (!usage?.windows?.length || !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return null;
  const { primary, windows } = pickPluginModelPickerWindow(
    usage,
    { id: modelId, displayName: modelName },
    now,
    { prefer: 'weekly' },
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

/** 插件引擎分组：引擎名命中搜索时整组列出，否则只列命中的模型；不可用的引擎可见但不能选。 */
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
    // 只装了插件但未登录 / 未就绪的引擎、用户在那台电脑上隐藏的引擎都不在模型选择器里占位；
    // 仅当前任务已选该引擎时保留以便识别状态。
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

/**
 * 解析收藏列表里的插件引擎条目（支持本机、同账号另一台电脑及插件引擎分享）：
 * 已隐藏但可用的引擎照常解析（与内置隐藏供应商同口径）；
 * 不可用引擎或已移除的模型返回 null，不删原收藏。
 */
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

/** 插件引擎收藏行是否命中搜索词。 */
export function matchesPluginEngineFavoriteQuery(
  row: UnifiedMobilePluginEngineRow,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.title, row.subtitle, row.engineName, row.remoteDevice?.name, row.modelId]
    .some((value) => value?.toLowerCase().includes(needle));
}

// —— 按电脑缓存的引擎列表 ——

interface CacheEntry {
  engines: MobilePluginEngine[];
  /** 这台电脑支持这个 channel(读到过列表，哪怕是空的)。 */
  supported: boolean;
  /**
   * 目录被权威判定为「没有可用引擎」(来源被移除/撤销，PRECONDITION_FAILED 等)。
   * 同样是空列表 + supported:false 也可能只是超时或离线，那不算答案。
   */
  settledUnavailable?: boolean;
}

const EMPTY_ENGINES: MobilePluginEngine[] = [];
const EMPTY_ENTRY: CacheEntry = { engines: EMPTY_ENGINES, supported: false };
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<void>>();
const deviceInvalidationGen = new Map<string, number>();
const deviceLoadedGen = new Map<string, number>();
const rereadAfterInFlight = new Set<string>();
const controlledCache = new Map<string, CacheEntry>();
const controlledInFlight = new Map<string, Promise<void>>();
const controlledLastReadAt = new Map<string, number>();
const controlledSourceInvalidationGen = new Map<string, number>();
const controlledSourceLoadedGen = new Map<string, number>();
const controlledRereadAfterInFlight = new Set<string>();
const controlledLocationsCache = new Map<string, ControlledPluginEngineLocation[]>();
const controlledLocationsInFlight = new Map<string, Promise<ControlledPluginEngineLocation[]>>();
const controlledLocationsReadAt = new Map<string, number>();
const controlledHostInvalidationGen = new Map<string, number>();
const controlledLocationsInvalidationGen = new Map<string, number>();
const controlledLocationsLoadedGen = new Map<string, number>();
const controlledLocationsRereadAfterInFlight = new Set<string>();
const CONTROLLED_REREAD_MS = 15_000;
/** Capped exponential backoff steps for transient `maker:model-catalog:read` failures (5s → 10s → 20s → 60s). */
export const CONTROLLED_CATALOG_FAILURE_BACKOFF_MS = [5_000, 10_000, 20_000, 60_000] as const;
const MAX_CONTROLLED_BACKOFF_ENTRIES = 256;
interface TransientFailureBackoff {
  consecutiveFailures: number;
  retryAfter: number;
}
const controlledFailureBackoff = new Map<string, TransientFailureBackoff>();
const controlledLocationsFailureBackoff = new Map<string, TransientFailureBackoff>();
let controlledBackoffResetEpoch = 0;
const controlledDeviceBackoffEpoch = new Map<string, number>();
const controlledLocationsBackoffEpoch = new Map<string, number>();
const controlledSourceBackoffEpoch = new Map<string, number>();
/** Short per-device coalescing window for rapid `maker:plugin-engines:changed` push bursts. */
export const MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS = 250;
const pushNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 待通知的恢复失效目标：同一轮里再恢复一次也只会多攒目标，不会多一次通知。 */
const pendingResumeNotifyDeviceIds = new Set<string>();
const pendingResumeNotifyHostIds = new Set<string>();
const trailingReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * 一条「回答失效」的读取瞬时失败后，退避窗口内不会再有新的失效来触发它：目录/位置清单停在
 * 「读取中」。按失效代次排有限次补读（在退避到期时发，不绕过退避本身的限流）。
 */
const controlledRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const controlledRetryAttempts = new Map<string, { generation: number; attempt: number }>();
/**
 * A read that answers an invalidation can still fail before Device Link finishes its 1.5s
 * reconnect budget (`maker:list-plugin-engines` rejects while the link is offline). That
 * failure leaves the catalogue stale with no further invalidation coming, so the
 * recovered-engine verdict would stay on 「读取中」 forever. Retry a bounded number of times;
 * a later push or a later foreground return settles it as well.
 */
const STALE_READ_RETRY_DELAYS_MS = [1_500, 4_000, 8_000] as const;
const staleReadRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Bounded stale-read budget per device, tagged with the invalidation generation it spends. */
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

function bumpEpochMap(map: Map<string, number>, key: string): void {
  const next = (map.get(key) ?? 0) + 1;
  map.delete(key);
  map.set(key, next);
  while (map.size > MAX_CONTROLLED_BACKOFF_ENTRIES) {
    map.delete(map.keys().next().value!);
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

function isWithinTransientFailureBackoff(
  map: Map<string, TransientFailureBackoff>,
  key: string,
  now: number,
): boolean {
  const entry = map.get(key);
  return entry !== undefined && now < entry.retryAfter;
}

function recordTransientFailureBackoff(
  map: Map<string, TransientFailureBackoff>,
  key: string,
  now: number,
): void {
  const prev = map.get(key);
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const delay = CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[
    Math.min(consecutiveFailures - 1, CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.length - 1)
  ]!;
  map.delete(key);
  map.set(key, { consecutiveFailures, retryAfter: now + delay });
  while (map.size > MAX_CONTROLLED_BACKOFF_ENTRIES) {
    map.delete(map.keys().next().value!);
  }
}

/** Reset transient failure backoff for `maker:model-catalog:read` (all peers on relay reconnect, or one recovered peer). */
export function resetControlledPluginEnginesBackoff(deviceId?: string): void {
  if (!deviceId) {
    controlledBackoffResetEpoch += 1;
    // 清掉定时器后必须叫醒这些来源的读者：挂在 scoped/legacy 链路上的来源，其设备代次不随主
    // 连接前进，只按连接代次重跑的 hook 不会重跑，刚被清掉的唯一一次补读没人接（#14511 审查 P2）。
    const affectedDeviceIds = new Set<string>([
      ...controlledLocationsFailureBackoff.keys(),
      ...controlledDeviceBackoffEpoch.keys(),
    ]);
    for (const key of controlledFailureBackoff.keys()) {
      try {
        const pair = JSON.parse(key) as unknown;
        if (Array.isArray(pair) && typeof pair[0] === 'string') affectedDeviceIds.add(pair[0]);
      } catch {
        // ignore malformed key
      }
    }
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
  bumpEpochMap(controlledDeviceBackoffEpoch, deviceId);
  controlledLocationsFailureBackoff.delete(deviceId);
  clearControlledRetry(`locations:${deviceId}`);
  for (const key of [...controlledFailureBackoff.keys()]) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && pair.length === 2 && (pair[0] === deviceId || pair[1] === deviceId)) {
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
      }
    } catch {
      // ignore malformed key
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
  // A new invalidation is a new recovery round (a push, or the reconnect-triggered read after
  // returning to the foreground): re-arm the budget instead of staying capped for the rest of
  // the session, which would leave the catalogue 「读取中」 after a late reconnect.
  const generation = deviceInvalidationGen.get(deviceId) ?? 0;
  const recorded = staleReadRetryAttempts.get(deviceId);
  const attempt = recorded?.generation === generation ? recorded.attempt : 0;
  if (attempt >= STALE_READ_RETRY_DELAYS_MS.length) return;
  staleReadRetryAttempts.set(deviceId, { generation, attempt: attempt + 1 });
  const timer = setTimeout(() => {
    if (staleReadRetryTimers.get(deviceId) === timer) staleReadRetryTimers.delete(deviceId);
    const checkActive = options?.isActive ?? (() => hasActiveDeviceReader(deviceId));
    if (!isPluginEngineCacheStale(deviceId) || !checkActive()) return;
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

/**
 * 瞬时失败后按退避到期时间排一次补读，同一个失效代次最多排到退避步数用完；
 * 新的失效会带来新的代次，预算随之重新武装。两条受控读取（引擎目录 / 位置清单）共用。
 */
function scheduleControlledRetryAfterBackoff(
  retryKey: string,
  generation: number,
  delayMs: number,
  work: () => void,
): void {
  if (controlledRetryTimers.has(retryKey)) return;
  const recorded = controlledRetryAttempts.get(retryKey);
  const attempt = recorded?.generation === generation ? recorded.attempt : 0;
  if (attempt >= CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.length) return;
  controlledRetryAttempts.delete(retryKey);
  controlledRetryAttempts.set(retryKey, { generation, attempt: attempt + 1 });
  while (controlledRetryAttempts.size > MAX_CONTROLLED_BACKOFF_ENTRIES) {
    controlledRetryAttempts.delete(controlledRetryAttempts.keys().next().value!);
  }
  const timer = setTimeout(() => {
    if (controlledRetryTimers.get(retryKey) === timer) controlledRetryTimers.delete(retryKey);
    work();
  }, Math.max(0, delayMs));
  (timer as unknown as { unref?: () => void })?.unref?.();
  controlledRetryTimers.set(retryKey, timer);
}

function clearControlledRetry(retryKey: string): void {
  const timer = controlledRetryTimers.get(retryKey);
  if (timer) clearTimeout(timer);
  controlledRetryTimers.delete(retryKey);
  controlledRetryAttempts.delete(retryKey);
}

function scheduleCoalescedInvalidationNotify(key: string, bumpTargets: () => void): void {
  // Keep the first deadline so continuous bursts refresh every 250ms instead of stalling.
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

export interface ControlledPluginEngineLocation {
  agentDeviceId: string;
  name: string;
  favoriteSource?: ProviderShareFavoriteSource;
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

/** Parse task-host `maker:model-catalog:read` `{ op: 'locations' }` reply into remote plugin engine candidates. */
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
    // Built-in provider shares never offer plugin engines.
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

/** Filter a remote source's engine list to engines opened for remote use with at least one permitted model. */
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
      // Owner's local hidden preference does not hide remotely offered engines;
      // provider shares never expose the sharer's account usage.
      delete next.hidden;
      if (isProviderShareAgentDeviceId(meta.deviceId)) delete next.reportsUsage;
      return next;
    });
}

export function setCachedControlledPluginEngines(
  controlledDeviceId: string,
  agentDeviceId: string,
  engines: MobilePluginEngine[],
  supported: boolean,
  settledUnavailable = false,
): boolean {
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
  publish();
  return true;
}

export function getCachedControlledPluginEngines(
  controlledDeviceId: string | null | undefined,
  agentDeviceId: string | null | undefined,
): readonly MobilePluginEngine[] {
  if (!controlledDeviceId || !agentDeviceId) return EMPTY_ENGINES;
  return controlledCache.get(controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId))?.engines ?? EMPTY_ENGINES;
}

/**
 * Same distinction for a controlled computer's sources: read through this computer,
 * the answer arrives as an engine list, so a successful empty read means the engine is
 * gone while a rejected or timed-out read says nothing about it. An entry left behind by
 * an invalidation whose re-read has not landed yet is not an answer either.
 */
export function hasSettledControlledPluginEngineCatalogue(
  controlledDeviceId: string | null | undefined,
  agentDeviceId: string | null | undefined,
): boolean {
  if (!controlledDeviceId || !agentDeviceId) return false;
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  const entry = controlledCache.get(key);
  if (!entry) return false;
  // 权威的「这个来源已经没了」也是答案：否则恢复草稿会在读取中一直等下去。
  if (entry.supported !== true && entry.settledUnavailable !== true) return false;
  return !isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId);
}

const EVICT_CONTROLLED_CATALOG_ERROR_CODES = new Set([
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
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

function evictMissingControlledCatalogs(
  controlledDeviceId: string,
  allowedAgentDeviceIds: ReadonlySet<string>,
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
    const entry = controlledCache.get(key);
    controlledCache.delete(key);
    controlledLastReadAt.delete(key);
    controlledFailureBackoff.delete(key);
    controlledInFlight.delete(key);
    controlledRereadAfterInFlight.delete(key);
    if (entry && (entry.engines.length > 0 || entry.supported)) evicted = true;
  }
  return evicted;
}

/** Read one remote/shared source's plugin engines through the task computer (`maker:model-catalog:read`). */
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
  const key = controlledPluginEngineCacheKey(controlledDeviceId, agentDeviceId);
  const existing = controlledInFlight.get(key);
  if (existing) {
    // 这次调用只是搭上在途的那一条（例如连接代次前进后 hook 重跑）。它若失败，不会再有下一次
    // 失效来触发重读，目录就一直不算落定、新建页停在「读取中」；所以排一次补读，由 finally 在
    // 它结束后统一调度（#14511 审查 P2）。
    if (!hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)) {
      controlledRereadAfterInFlight.add(key);
    }
    return existing;
  }
  const now = Date.now();
  const lastRead = controlledLastReadAt.get(key) ?? 0;
  const stale = isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId);
  if (!options?.force && isWithinTransientFailureBackoff(controlledFailureBackoff, key, now)) {
    return Promise.resolve();
  }
  if (!options?.force && !stale && controlledCache.has(key) && now - lastRead < CONTROLLED_REREAD_MS) {
    return Promise.resolve();
  }
  const startGen = controlledReadGen(controlledDeviceId, agentDeviceId);
  const startBackoffEpoch = controlledSourceBackoffEpochOf(controlledDeviceId, agentDeviceId, key);
  // Same as the local read: only a read that answers an invalidation settles the source,
  // and an identical list still has to tell subscribers that the catalogue caught up.
  const answersInvalidation = startGen > (controlledSourceLoadedGen.get(key) ?? 0);
  const run = invoke<unknown>(controlledDeviceId, 'maker:model-catalog:read', [{
    op: 'read',
    agentDeviceId,
    channel: 'maker:list-plugin-engines',
    args: [],
  }])
    .then((raw) => {
      if (!isMobileAuthOwnerCurrent(owner) || controlledInFlight.get(key) !== run) return;
      controlledFailureBackoff.delete(key);
      clearControlledRetry(`catalog:${key}`);
      const currentGen = controlledReadGen(controlledDeviceId, agentDeviceId);
      controlledSourceLoadedGen.set(key, Math.max(controlledSourceLoadedGen.get(key) ?? 0, startGen));
      if (currentGen === startGen) controlledLastReadAt.set(key, Date.now());
      const offered = normalizeOfferedRemotePluginEngines(raw, {
        deviceId: agentDeviceId,
        deviceName: options?.deviceName,
        favoriteSource: options?.favoriteSource,
      });
      const published = setCachedControlledPluginEngines(controlledDeviceId, agentDeviceId, offered, true);
      if (!published && answersInvalidation && currentGen === startGen) publish();
    })
    .catch((error: unknown) => {
      if (!isMobileAuthOwnerCurrent(owner) || controlledInFlight.get(key) !== run) return;
      if (shouldEvictControlledCatalogError(error)) {
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
        // 权威的「这个来源已经没了」也是答案：与成功路径一样推进代次，否则这条回答
        // 永远算「没落地」，恢复草稿会一直停在读取中（审查 P1）。
        const currentGen = controlledReadGen(controlledDeviceId, agentDeviceId);
        controlledSourceLoadedGen.set(key, Math.max(controlledSourceLoadedGen.get(key) ?? 0, startGen));
        if (currentGen === startGen) {
          controlledLastReadAt.set(key, Date.now());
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
          recordTransientFailureBackoff(controlledFailureBackoff, key, Date.now());
          // 回答失效的这条读失败了，退避窗口内不会再有新的失效来触发它，选中来源会一直停在
          // 「读取中」；按退避到期时间排有限次补读，有活跃消费者才补（#14511 审查 P2）。
          if (answersInvalidation) {
            const retryAfter = controlledFailureBackoff.get(key)?.retryAfter ?? 0;
            scheduleControlledRetryAfterBackoff(
              `catalog:${key}`,
              startGen,
              retryAfter - Date.now(),
              () => {
                if (!isMobileAuthOwnerCurrent(owner)) return;
                const checkActive = options?.isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
                if (!checkActive()) return;
                if (!isControlledPluginEngineCacheStale(controlledDeviceId, agentDeviceId)) return;
                void loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke, options);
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
          && isMobileAuthOwnerCurrent(owner)
          && checkActive()
        ) {
          scheduleTrailingRead(`controlled:${key}`, () => {
            if (
              isMobileAuthOwnerCurrent(owner)
              && checkActive()
              && !hasSettledControlledPluginEngineCatalogue(controlledDeviceId, agentDeviceId)
            ) {
              void loadControlledPluginEngines(controlledDeviceId, agentDeviceId, invoke, options);
            }
          });
        }
      }
    });
  controlledInFlight.set(key, run);
  return run;
}

/** Prefetch a remote/shared plugin engine catalog once (or when invalidated) for task list icon resolution. */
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
  const existing = controlledLocationsInFlight.get(controlledDeviceId);
  if (existing) {
    // 代次在这一轮读取在途期间又前进了（连接代次前进后 hook 重跑、失效补读）：这次调用只是
    // 搭车，旧请求失败后不会再有触发，位置清单会一直停在旧值；排一次补读，由 finally 调度
    // （#14511 审查 P2）。
    if (isControlledLocationsCacheStale(controlledDeviceId)) {
      controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
    }
    return existing;
  }
  const now = Date.now();
  const lastRead = controlledLocationsReadAt.get(controlledDeviceId) ?? 0;
  const stale = isControlledLocationsCacheStale(controlledDeviceId);
  if (!force && isWithinTransientFailureBackoff(controlledLocationsFailureBackoff, controlledDeviceId, now)) {
    return Promise.resolve(controlledLocationsCache.get(controlledDeviceId) ?? []);
  }
  if (!force && !stale && controlledLocationsCache.has(controlledDeviceId) && now - lastRead < CONTROLLED_REREAD_MS) {
    return Promise.resolve(controlledLocationsCache.get(controlledDeviceId) ?? []);
  }
  const startGen = controlledLocationsReadGen(controlledDeviceId);
  const startBackoffEpoch = controlledLocationsBackoffEpochOf(controlledDeviceId);
  const run = invoke<unknown>(controlledDeviceId, 'maker:model-catalog:read', [{ op: 'locations' }])
    .then((raw) => {
      if (!isMobileAuthOwnerCurrent(owner)) return [];
      controlledLocationsFailureBackoff.delete(controlledDeviceId);
      clearControlledRetry(`locations:${controlledDeviceId}`);
      const parsed = parseControlledModelLocations(controlledDeviceId, raw);
      const complete = !(
        raw && typeof raw === 'object' && !Array.isArray(raw)
        && (raw as { status?: unknown }).status === 'degraded'
      );
      const currentGen = controlledLocationsReadGen(controlledDeviceId);
      controlledLocationsLoadedGen.set(controlledDeviceId, Math.max(controlledLocationsLoadedGen.get(controlledDeviceId) ?? 0, startGen));
      if (currentGen === startGen) controlledLocationsReadAt.set(controlledDeviceId, Date.now());
      const previous = controlledLocationsCache.get(controlledDeviceId);
      const changed = !previous || JSON.stringify(previous) !== JSON.stringify(parsed);
      if (changed) controlledLocationsCache.set(controlledDeviceId, parsed);
      const evicted = complete
        ? evictMissingControlledCatalogs(controlledDeviceId, new Set(parsed.map((loc) => loc.agentDeviceId)))
        : false;
      if (changed || evicted) publish();
      return parsed;
    })
    .catch((error: unknown) => {
      if (!isMobileAuthOwnerCurrent(owner)) return [];
      if (shouldEvictControlledCatalogError(error)) {
        controlledLocationsFailureBackoff.delete(controlledDeviceId);
        clearControlledRetry(`locations:${controlledDeviceId}`);
        if (controlledLocationsReadGen(controlledDeviceId) === startGen) {
          controlledLocationsReadAt.set(controlledDeviceId, Date.now());
        }
        const previous = controlledLocationsCache.get(controlledDeviceId);
        const changed = !previous || previous.length > 0;
        controlledLocationsCache.set(controlledDeviceId, []);
        const evicted = evictMissingControlledCatalogs(controlledDeviceId, new Set());
        if (changed || evicted) publish();
        return [];
      }
      if (!controlledLocationsCache.has(controlledDeviceId)) {
        controlledLocationsCache.set(controlledDeviceId, []);
      }
      if (
        controlledLocationsReadGen(controlledDeviceId) === startGen
        && controlledLocationsBackoffEpochOf(controlledDeviceId) === startBackoffEpoch
      ) {
        recordTransientFailureBackoff(controlledLocationsFailureBackoff, controlledDeviceId, Date.now());
        // 回前台后新发起的那条位置读取自己失败时，排队的那次调用会直接撞在冷却上返回，
        // 冷却到期也没人再发；按退避到期时间排有限次补读（#14511 审查 P2）。
        if (isControlledLocationsCacheStale(controlledDeviceId)) {
          const retryAfter = controlledLocationsFailureBackoff.get(controlledDeviceId)?.retryAfter ?? 0;
          scheduleControlledRetryAfterBackoff(
            `locations:${controlledDeviceId}`,
            startGen,
            retryAfter - Date.now(),
            () => {
              if (!isMobileAuthOwnerCurrent(owner)) return;
              const checkActive = isActive ?? (() => hasActiveControlledReader(controlledDeviceId));
              if (!checkActive()) return;
              if (!isControlledLocationsCacheStale(controlledDeviceId)) return;
              void loadControlledPluginEngineLocations(controlledDeviceId, invoke, false, isActive).then((nextLocs) => {
                if (!isMobileAuthOwnerCurrent(owner) || nextLocs.length === 0) return;
                controlledNotifyVersion.set(
                  controlledDeviceId,
                  (controlledNotifyVersion.get(controlledDeviceId) ?? 0) + 1,
                );
                for (const listener of invalidationListeners) listener();
              });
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
          && isMobileAuthOwnerCurrent(owner)
          && checkActive()
        ) {
          scheduleTrailingRead(`locations:${controlledDeviceId}`, () => {
            if (
              !isMobileAuthOwnerCurrent(owner)
              || !checkActive()
              || !isControlledLocationsCacheStale(controlledDeviceId)
            ) return;
            void loadControlledPluginEngineLocations(controlledDeviceId, invoke, false, isActive).then((nextLocs) => {
              if (!isMobileAuthOwnerCurrent(owner) || nextLocs.length === 0) return;
              // Wake active `useControlledRemotePluginEngines` so any newly discovered locations
              // immediately load their plugin engine catalogues.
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

/** 读到的列表写进缓存；内容没变不通知。 */
export function setCachedPluginEngines(deviceId: string, engines: MobilePluginEngine[], supported: boolean): boolean {
  const previous = cache.get(deviceId);
  if (previous && previous.supported === supported && sameEngines(previous.engines, engines)) return false;
  pluginUsageReader.retainReportingEngines(getMobileAuthOwner(), deviceId, supported ? engines : []);
  cache.set(deviceId, { engines: engines.length ? engines : EMPTY_ENGINES, supported });
  publish();
  return true;
}

export function getCachedPluginEngines(deviceId: string | null | undefined): readonly MobilePluginEngine[] {
  return (deviceId ? cache.get(deviceId)?.engines : undefined) ?? EMPTY_ENGINES;
}

export function hasCachedPluginEngineCatalogue(deviceId: string | null | undefined): boolean {
  return !!deviceId && cache.has(deviceId);
}

/**
 * Whether this computer's engine catalogue was read and has not been invalidated since.
 * A failed or unsupported read also leaves an empty cache entry, so only `supported`
 * separates "no engines" from "we never heard back"; a stale entry means a later
 * invalidation asked for a re-read that has not landed yet (possibly timed out), which is
 * not evidence that an engine is gone.
 */
export function hasSettledPluginEngineCatalogue(deviceId: string | null | undefined): boolean {
  return !!deviceId && cache.get(deviceId)?.supported === true && !isPluginEngineCacheStale(deviceId);
}

/** Whether a local or same-account remote plugin engine declares `reportsUsage: true`. */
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

/**
 * Driven by DeviceLinkContext's AppState listener so every plugin-engine hook pauses push
 * refreshes in background.
 *
 * `resumedFromBackground` marks the return that actually left the app (`background`), because
 * only that gap can swallow a push. iOS reports `inactive` for Control Center, the app
 * switcher and system permission sheets; those returns keep the last push and must not
 * invalidate every catalogue behind the controlled cooldown.
 */
export function setMobileAppForegroundForPluginEngines(
  active: boolean,
  options?: { resumedFromBackground?: boolean },
): void {
  if (mobileAppForeground === active) return;
  mobileAppForeground = active;
  // #14511: the push that says a catalogue changed cannot reach a backgrounded app, so the
  // entry left behind resumes "fresh" and a consumer that only reads a fresh cache (the
  // recovered-engine verdict) would trust a list it may have missed. Coming back from a real
  // background stay therefore asks every known catalogue for one re-read.
  if (active && options?.resumedFromBackground === true) invalidateKnownPluginEngineCataloguesForResume();
  for (const listener of appForegroundListeners) listener();
}

function invalidateKnownPluginEngineCataloguesForResume(): void {
  // Bump every generation first, then notify once: per-key timers would deliver one store
  // publication per historically cached device (and one more per controlled host) right after
  // a resume, which is O(cached devices) synchronous re-renders for a single round of reads.
  for (const deviceId of new Set([...cache.keys(), ...inFlight.keys()])) {
    pendingResumeNotifyDeviceIds.add(deviceId);
    invalidatePluginEnginesCache(deviceId, { deferNotify: true });
  }
  // A read that started before the app backgrounded has no cache entry yet, so it is in
  // flight only: it needs the same marker, or its `finally` finds nothing to re-read and
  // the recovered remote engine stays on 「读取中」.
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
      // ignore malformed key
    }
  }
  // 位置清单要按电脑整条失效：只发过 `op: 'locations'` 的电脑在上面两张表里都不在；而已经有
  // 引擎条目的电脑，按来源失效不会动位置代次（来源已经在旧位置清单里时那条分支直接返回），
  // 后台期间新加的分享同样读不回来。两类都要覆盖（#14511 审查 P2）。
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

/** 退出账号 / 切换账号时清掉，不把上一个账号的电脑引擎带过去。 */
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
  // An exhausted budget has no timer left but keeps its counter; the reset below zeroes the
  // generation it was tagged with, so a stale entry would be trusted again after sign-in.
  for (const deviceId of new Set([...staleReadRetryTimers.keys(), ...staleReadRetryAttempts.keys()])) {
    clearStaleReadRetry(deviceId);
  }
  controlledInFlight.clear();
  controlledLastReadAt.clear();
  controlledSourceInvalidationGen.clear();
  controlledSourceLoadedGen.clear();
  controlledRereadAfterInFlight.clear();
  controlledLocationsInFlight.clear();
  controlledLocationsReadAt.clear();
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
  publish();
}

/**
 * Mark a computer's cached plugin engines stale after a `maker:plugin-engines:changed` push.
 * Retains the last known list until re-read so UI labels/icons do not flicker, preserves the
 * 60s picker refresh cooldown, and coalesces rapid push bursts for only affected consumers.
 */
export function invalidatePluginEnginesCache(deviceId: string, options?: { deferNotify?: boolean }): void {
  if (!deviceId) return;
  deviceInvalidationGen.set(deviceId, (deviceInvalidationGen.get(deviceId) ?? 0) + 1);
  if (inFlight.has(deviceId)) rereadAfterInFlight.add(deviceId);
  let pendingHosts = pendingAffectedHostsBySource.get(deviceId);
  if (!pendingHosts) {
    pendingHosts = new Set<string>();
    pendingAffectedHostsBySource.set(deviceId, pendingHosts);
  }
  const controlledKeys = new Set([
    ...controlledLastReadAt.keys(),
    ...controlledCache.keys(),
    ...controlledInFlight.keys(),
    ...controlledFailureBackoff.keys(),
  ]);
  for (const key of controlledKeys) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[1] === deviceId) {
        controlledSourceInvalidationGen.set(key, (controlledSourceInvalidationGen.get(key) ?? 0) + 1);
        controlledLastReadAt.delete(key);
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
        bumpEpochMap(controlledSourceBackoffEpoch, key);
        pendingHosts.add(pair[0]);
        if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
      }
    } catch {
      // ignore malformed key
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

/**
 * 回前台补读只要位置清单时用：整台电脑的位置代次前进一次，在飞的那条请求因此排上补读。
 * 引擎条目按来源失效（见 `invalidateControlledPluginEnginesCache`），但来源已经出现在位置
 * 清单里时那条路径不动位置代次，新加进来的分享就永远读不回来。
 */
function invalidateControlledLocationsForResume(controlledDeviceId: string): void {
  controlledLocationsInvalidationGen.set(
    controlledDeviceId,
    (controlledLocationsInvalidationGen.get(controlledDeviceId) ?? 0) + 1,
  );
  controlledLocationsReadAt.delete(controlledDeviceId);
  // 回前台是一次新的读取意图：后台前那次失败排下的重试冷却（最长 60s）会让这次补读直接
  // 读缓存返回，代次虽然前进了却没人再触发，后台期间新加的分享要等到用户重开选择器
  // （#14511 审查 P2）。代次一并对齐，在飞的那条失败也不再按旧代次记冷却。
  controlledLocationsFailureBackoff.delete(controlledDeviceId);
  clearControlledRetry(`locations:${controlledDeviceId}`);
  bumpEpochMap(controlledLocationsBackoffEpoch, controlledDeviceId);
  if (controlledLocationsInFlight.has(controlledDeviceId)) {
    controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
  }
}

/** Mark routed plugin-engine caches stale for a controlled task computer (scoped to one source when provided). */
export function invalidateControlledPluginEnginesCache(
  controlledDeviceId: string,
  sourceDeviceId?: string,
  options?: { deferNotify?: boolean },
): void {
  if (!controlledDeviceId) return;
  if (sourceDeviceId) {
    const key = controlledPluginEngineCacheKey(controlledDeviceId, sourceDeviceId);
    controlledSourceInvalidationGen.set(key, (controlledSourceInvalidationGen.get(key) ?? 0) + 1);
    controlledLastReadAt.delete(key);
    controlledFailureBackoff.delete(key);
    clearControlledRetry(`catalog:${key}`);
    bumpEpochMap(controlledSourceBackoffEpoch, key);
    if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
    const knownLocations = controlledLocationsCache.get(controlledDeviceId);
    if (!knownLocations || !knownLocations.some((loc) => loc.agentDeviceId === sourceDeviceId)) {
      controlledLocationsInvalidationGen.set(
        controlledDeviceId,
        (controlledLocationsInvalidationGen.get(controlledDeviceId) ?? 0) + 1,
      );
      controlledLocationsReadAt.delete(controlledDeviceId);
      controlledLocationsFailureBackoff.delete(controlledDeviceId);
      clearControlledRetry(`locations:${controlledDeviceId}`);
      bumpEpochMap(controlledLocationsBackoffEpoch, controlledDeviceId);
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
  controlledLocationsReadAt.delete(controlledDeviceId);
  controlledLocationsFailureBackoff.delete(controlledDeviceId);
  clearControlledRetry(`locations:${controlledDeviceId}`);
  bumpEpochMap(controlledLocationsBackoffEpoch, controlledDeviceId);
  if (controlledLocationsInFlight.has(controlledDeviceId)) {
    controlledLocationsRereadAfterInFlight.add(controlledDeviceId);
  }
  const controlledKeys = new Set([
    ...controlledLastReadAt.keys(),
    ...controlledCache.keys(),
    ...controlledInFlight.keys(),
    ...controlledFailureBackoff.keys(),
  ]);
  for (const key of controlledKeys) {
    try {
      const pair = JSON.parse(key) as unknown;
      if (Array.isArray(pair) && pair.length === 2 && pair[0] === controlledDeviceId) {
        controlledLastReadAt.delete(key);
        controlledFailureBackoff.delete(key);
        clearControlledRetry(`catalog:${key}`);
        bumpEpochMap(controlledSourceBackoffEpoch, key);
        if (controlledInFlight.has(key)) controlledRereadAfterInFlight.add(key);
      }
    } catch {
      // ignore malformed key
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

/** 同一台电脑并发只读一次；临时断开时保留最后一次读到的引擎。 */
export function loadPluginEngines(
  deviceId: string,
  reader: PluginEngineReader,
  options?: { isActive?: () => boolean },
): Promise<void> {
  ensureOwnerSubscription();
  const owner = getMobileAuthOwner();
  if (!owner.accountId) return Promise.resolve();
  const existing = inFlight.get(deviceId);
  if (existing) return existing;
  const startGen = deviceInvalidationGen.get(deviceId) ?? 0;
  // This read answers an invalidation when the pushed generation is ahead of the one the
  // cache was loaded at. Such a read settles the catalogue even when it returns the same
  // list, and subscribers waiting on that settlement only learn about it here.
  const answersInvalidation = startGen > (deviceLoadedGen.get(deviceId) ?? 0);
  const run = reader.listPluginEngines()
    .then((engines) => {
      if (!isMobileAuthOwnerCurrent(owner)) return;
      clearStaleReadRetry(deviceId);
      deviceLoadedGen.set(deviceId, Math.max(deviceLoadedGen.get(deviceId) ?? 0, startGen));
      const published = setCachedPluginEngines(deviceId, engines, true);
      if (!published && answersInvalidation && (deviceInvalidationGen.get(deviceId) ?? 0) === startGen) publish();
    })
    .catch(() => {
      // 旧电脑没有这个 channel，或读失败：保留已读到的列表与失效标记以便下次重试。
      if (isMobileAuthOwnerCurrent(owner) && !cache.has(deviceId)) {
        setCachedPluginEngines(deviceId, [], false);
      }
      // 这条读本身就在回答失效代次（回前台补读）时，失败后没有新的失效来触发下一次，
      // 目录会一直停在「已失效」：定次补读，链路接上后落定。
      if (answersInvalidation && isMobileAuthOwnerCurrent(owner)) {
        scheduleStaleReadRetry(deviceId, reader, options);
      }
    })
    .finally(() => {
      if (inFlight.get(deviceId) === run) {
        inFlight.delete(deviceId);
        const checkActive = options?.isActive ?? (() => hasActiveDeviceReader(deviceId));
        if (
          rereadAfterInFlight.delete(deviceId)
          && isMobileAuthOwnerCurrent(owner)
          && checkActive()
        ) {
          scheduleTrailingRead(`device:${deviceId}`, () => {
            if (
              isMobileAuthOwnerCurrent(owner)
              && checkActive()
              && isPluginEngineCacheStale(deviceId)
            ) {
              void loadPluginEngines(deviceId, reader, options);
            }
          });
        }
      }
    });
  inFlight.set(deviceId, run);
  return run;
}

/** Lists with plugin tasks share one initial catalogue read per device (and re-read when invalidated). */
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

/** 插件重新上报模型需要一点时间：请求后只再读一次，不轮询。 */
const REFRESH_REREAD_DELAY_MS = 2500;
const lastRefreshAt = new Map<string, number>();
const REFRESH_MIN_INTERVAL_MS = 60_000;
// 账号变了：缓存里是上一个账号的电脑，整份丢掉(第一次读列表时才订阅)。
let ownerSubscribed = false;
function ensureOwnerSubscription(): void {
  if (ownerSubscribed) return;
  ownerSubscribed = true;
  subscribeMobileAuthOwner(clearPluginEngineCache);
}

/** 模型选择器打开：读当前列表，并请那台电脑的插件重新上报模型(那台按插件冷却)。 */
export function refreshPluginEnginesForPicker(
  deviceId: string,
  reader: PluginEngineReader,
  now = Date.now(),
  options?: { isActive?: () => boolean },
): void {
  const owner = getMobileAuthOwner();
  void loadPluginEngines(deviceId, reader, options).then(() => {
    if (
      !isMobileAuthOwnerCurrent(owner)
      || !(options?.isActive?.() ?? true)
      || !cache.get(deviceId)?.engines.length
    ) return;
    const last = lastRefreshAt.get(deviceId) ?? 0;
    if (now - last < REFRESH_MIN_INTERVAL_MS) return;
    lastRefreshAt.set(deviceId, now);
    void reader.refreshPluginEngines().catch(() => undefined);
    setTimeout(() => {
      if (isMobileAuthOwnerCurrent(owner) && (options?.isActive?.() ?? true)) {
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

/** Until a computer's catalogue is known, its usage endpoint can still answer directly. */
export function usePluginEngineUsageSupport(deviceId: string, providerId: string | null | undefined) {
  const snapshot = () => {
    const entry = cache.get(deviceId);
    if (!providerId || !entry?.supported) return undefined;
    return findPluginEngine(entry.engines, providerId)?.reportsUsage === true;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * 某台电脑的插件引擎列表。enabled 为 false(远程 SSH、另一台电脑上的 Agent 等)时返回空列表且不读。
 * 挂载时读一次；`refresh` 给模型选择器打开时用。
 */
export function usePluginEngines(
  reader: PluginEngineReader | null,
  deviceId: string | null | undefined,
  enabled: boolean,
  pushRefreshActive: boolean,
): { engines: readonly MobilePluginEngine[]; refresh(): void } {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const currentInvalidationVersion = usePluginEngineInvalidationVersion(deviceId);
  const appForeground = useMobileAppForeground();
  const active = enabled && !!deviceId && !!reader;
  const visible = active && pushRefreshActive && appForeground;
  useEffect(() => {
    if (!visible) return;
    return retainActivePluginEngineReader(deviceId!);
  }, [visible, deviceId]);
  useEffect(() => {
    if (!visible || (cache.get(deviceId!)?.supported === true && !isPluginEngineCacheStale(deviceId!))) return;
    void loadPluginEngines(deviceId!, reader!, { isActive: () => hasActiveDeviceReader(deviceId!) });
  }, [visible, deviceId, reader, currentInvalidationVersion]);
  const refresh = useCallback(() => {
    if (visible) {
      refreshPluginEnginesForPicker(deviceId!, reader!, Date.now(), {
        isActive: () => hasActiveDeviceReader(deviceId!),
      });
    }
  }, [visible, deviceId, reader]);
  return { engines: active ? getCachedPluginEngines(deviceId) : EMPTY_ENGINES, refresh };
}

/**
 * Remote & shared plugin engines available to a controlled task computer, read through that
 * computer's `maker:model-catalog:read` channel (matching Desktop `controlledPluginEngineSources`).
 */
export function useControlledRemotePluginEngines(input: {
  controlledDeviceId: string | null | undefined;
  enabled: boolean;
  /** False when the hosting screen is covered or the app is backgrounded; pauses push refreshes until visible. */
  pushRefreshActive: boolean;
  /** True when the model picker is open and should discover all remote/shared sources. */
  discoverAll?: boolean;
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
  const [locationsSettled, setLocationsSettled] = useState(false);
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
      const shouldReadLocations = discoverAll
        && (!onlyStale || !controlledLocationsCache.has(controlledDeviceId) || isControlledLocationsCacheStale(controlledDeviceId));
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
        ? [...targets.values()].filter((loc) =>
          !controlledCache.has(controlledPluginEngineCacheKey(controlledDeviceId, loc.agentDeviceId))
          || isControlledPluginEngineCacheStale(controlledDeviceId, loc.agentDeviceId))
        : [...targets.values()];
      await Promise.all(
        toRead.map((loc) =>
          loadControlledPluginEngines(controlledDeviceId, loc.agentDeviceId, invoke, {
            force,
            deviceName: loc.name,
            favoriteSource: loc.favoriteSource,
            isActive,
          }),
        ),
      );
      if (!isActive || isActive()) setLocationsSettled(true);
    };
    void loadSources();
  }, [active, controlledDeviceId, discoverAll, input.invoke, keepKey]);

  const lastInvalidationVersionRef = useRef(currentInvalidationVersion);
  const openDiscoveryDevice = useRef<string | null>(null);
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
    const openingDevice = visible && discoverAll && input.refreshOnDiscoveryOpen ? controlledDeviceId : null;
    const force = openingDevice !== null && openingDevice !== openDiscoveryDevice.current;
    openDiscoveryDevice.current = openingDevice;
    if (!visible) return;
    fetchAll(force, () => hasActiveControlledReader(controlledDeviceId), false);
    lastInvalidationVersionRef.current = currentInvalidationVersion;
  }, [visible, controlledDeviceId, fetchAll, input.connectionEpoch, discoverAll, input.refreshOnDiscoveryOpen]);

  useEffect(() => {
    if (!visible) return;
    if (currentInvalidationVersion === lastInvalidationVersionRef.current) return;
    lastInvalidationVersionRef.current = currentInvalidationVersion;
    // Push-driven invalidations only re-read the affected stale route(s) without forcing
    // a TTL locations/all-sources sweep across unrelated execution computers.
    fetchAll(false, () => hasActiveControlledReader(controlledDeviceId), true);
  }, [visible, controlledDeviceId, fetchAll, currentInvalidationVersion]);

  const refresh = useCallback(() => {
    if (visible) fetchAll(true, () => hasActiveControlledReader(controlledDeviceId));
  }, [visible, controlledDeviceId, fetchAll]);

  const engines = useMemo(() => {
    if (!active) return EMPTY_ENGINES;
    const locations = controlledLocationsCache.get(controlledDeviceId) ?? [];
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
      // Skip offline sources unless kept by an active/pending task.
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

/** 任务列表等只读场景：已读到过的引擎(没读到过返回 null，调用方显示通用引擎标识)。 */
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
