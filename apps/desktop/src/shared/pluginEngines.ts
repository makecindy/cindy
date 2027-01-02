import {
  isModelSelectableForNewRoute,
  modelProtocolComparison,
  type AgentKind,
  type CatalogModel,
  type ModelInterfaceSnapshot,
  type ProviderView,
} from '@cindy/model-providers';
import { normalizeModelSpeeds, offersFastMode, type FastMode, type ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import { GHOST_HARNESS_MODEL_PROTOCOLS, type GhostHarnessModelProtocol } from '@cindy/plugin-protocol';

export const PLUGIN_ENGINE_AGENT_KIND = 'acp' as const;
export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';
export const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';

export function isPluginEngineModelDisabled(model: string, disabledModels?: readonly string[]): boolean {
  return !!disabledModels?.length
    && (model === PLUGIN_ENGINE_DEFAULT_MODEL || disabledModels.includes(model));
}

export const PLUGIN_ENGINES_INVOKE = {
  LIST: 'maker:list-plugin-engines',
  USAGE: 'maker:get-plugin-engine-usage',
  REFRESH: 'maker:refresh-plugin-engines',
  SET_REMOTE_USE: 'maker:set-plugin-engine-remote-use',
  SET_PREFS: 'maker:set-plugin-engine-prefs',
} as const;

export const PLUGIN_ENGINES_PUSH = {
  CHANGED: 'maker:plugin-engines-changed',
} as const;

export const PLUGIN_ENGINE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PluginEngineEffort = (typeof PLUGIN_ENGINE_EFFORTS)[number];

export function isPluginEngineEffort(value: unknown): value is PluginEngineEffort {
  return typeof value === 'string' && (PLUGIN_ENGINE_EFFORTS as readonly string[]).includes(value);
}

const BYOK_MESSAGES_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function byokMessagesEffortOptions(model: { efforts: readonly string[]; defaultEffort?: string | null }) {
  const efforts = BYOK_MESSAGES_EFFORTS.filter(effort => model.efforts.includes(effort));
  const defaultEffort = efforts.find(effort => effort === model.defaultEffort) ?? null;
  return { efforts, defaultEffort };
}

export interface PluginEngineReportedModelDetails {
  modelId: string;
  imageInput?: boolean;
  contextWindow?: number;
}

export interface PluginEngineModel {
  id: string;
  displayName: string;
  description?: string;
  group?: string;
  efforts?: PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
  declaredDefaultEffort?: PluginEngineEffort | null;
  speeds?: ModelSpeed[];
}

export const PLUGIN_ENGINE_PERMISSION_MODE_IDS = ['ask', 'default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const;
export type PluginEnginePermissionModeId = (typeof PLUGIN_ENGINE_PERMISSION_MODE_IDS)[number];

export function isPluginEnginePermissionModeId(value: unknown): value is PluginEnginePermissionModeId {
  return typeof value === 'string' && (PLUGIN_ENGINE_PERMISSION_MODE_IDS as readonly string[]).includes(value);
}

export interface NewTaskPluginEngineSelection {
  providerId: string;
  deviceId?: string;
  modelId: string;
  permissionMode?: PluginEnginePermissionModeId;
  effort?: PluginEngineEffort;
  fastMode?: FastMode;
}

export interface PluginEnginePermissionMode {
  id: PluginEnginePermissionModeId;
  displayName: string;
  description?: string;
}

export type PluginEngineUsageTask = { sessionId: string } & (
  | { hosted?: false }
  | { hosted: true; hostedForDeviceId?: string }
);

export interface PluginEngineView {
  reportsUsage?: true;
  key: string;
  providerId: string;
  ghostId: string;
  harnessId: string;
  name: string;
  harnessBrand?: 'antigravity';
  description?: string;
  iconDataUrl?: string;
  availability: {
    state: 'available' | 'unavailable' | 'unknown';
    reason?: string;
    message?: string;
    version?: string;
  };
  models: PluginEngineModel[];
  defaultModelAllowed?: boolean;
  permissionModes: PluginEnginePermissionMode[];
  defaultPermissionMode: PluginEnginePermissionModeId;
  remoteUse?: { supported: boolean; enabled: boolean; shareSupported?: boolean };
  hostToolsOnly?: true;
  hidden?: true;
  suspended?: true;
  declaredName?: string;
  disabledModels?: PluginEngineModel[];
  reportedModelDetails?: PluginEngineReportedModelDetails[];
  modelEfforts?: Readonly<Partial<Record<string, PluginEngineEffort>>>;
  accounts?: { methods: Array<{ id: string; label: string; kind: 'browser' | 'secret'; secretLabel?: string }> };
  accountProviderOf?: string;
  byokModelRelay?: true;
  boundByokModels?: Record<string, string[]>;
  hostModelRouting?: {
    protocols: GhostHarnessModelProtocol[];
    providers?: string[];
  };
  hostModelRoutingDeclared?: true;
  standaloneProvider?: true;
}

export interface PluginEnginePrefsInput {
  ownerStamp?: import('./dataOwnerPush.js').DataOwnerPushStamp;
  key: string;
  name?: string | null;
  hidden?: boolean;
  suspended?: boolean;
  models?: { ids: string[]; disabled: boolean };
  modelEffort?: { id: string; effort: PluginEngineEffort | null };
}

export const PLUGIN_ENGINE_NAME_MAX = 64;

export function isPluginEngineOfferedRemotely(view: Pick<PluginEngineView, 'availability' | 'remoteUse'>): boolean {
  return view.remoteUse?.supported === true && view.remoteUse.enabled === true && view.availability.state !== 'unavailable';
}

export function parseOfferedPluginEngines(raw: unknown): PluginEngineView[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): PluginEngineView[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const view = item as Partial<PluginEngineView>;
    const key = typeof view.key === 'string' ? view.key : '';
    if (!key || view.providerId !== pluginEngineProviderId(key) || !pluginEngineKeyFromProviderId(view.providerId)) return [];
    if (typeof view.name !== 'string' || !view.name || !Array.isArray(view.models)) return [];
    if (view.suspended === true) return [];
    const availability = view.availability;
    if (!availability || typeof availability !== 'object' || typeof availability.state !== 'string') return [];
    const remoteUse = view.remoteUse;
    if (!remoteUse || typeof remoteUse !== 'object') return [];
    const disabledIds = Array.isArray(view.disabledModels)
      ? view.disabledModels.flatMap((model) => typeof model?.id === 'string' && model.id ? [model.id] : [])
      : [];
    const models = view.models.filter((model): model is PluginEngineModel =>
      !!model && typeof model === 'object' && typeof model.id === 'string' && !!model.id && typeof model.displayName === 'string'
      && !isPluginEngineModelDisabled(model.id, disabledIds))
      .map(({ speeds: rawSpeeds, ...model }) => {
        const speeds = normalizeModelSpeeds(rawSpeeds);
        return {
          ...model,
          ...(Array.isArray(model.efforts) ? { efforts: model.efforts.filter(isPluginEngineEffort) } : {}),
          ...(speeds ? { speeds } : {}),
        };
      });
    const permissionModes = Array.isArray(view.permissionModes)
      ? view.permissionModes.filter((mode): mode is PluginEnginePermissionMode =>
        !!mode && typeof mode === 'object' && isPluginEnginePermissionModeId(mode.id) && typeof mode.displayName === 'string')
      : [];
    const rawRouting = view.hostModelRouting;
    const validProtocols = Array.isArray(rawRouting?.protocols)
      ? rawRouting.protocols.filter(p => GHOST_HARNESS_MODEL_PROTOCOLS.includes(p))
      : [];
    const validProviders = Array.isArray(rawRouting?.providers)
      ? rawRouting.providers.filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(s))
      : undefined;
    const hostModelRouting = validProtocols.length > 0
      ? { protocols: validProtocols, ...(validProviders?.length ? { providers: validProviders } : {}) }
      : undefined;
    const offered: PluginEngineView = {
      ...(view as PluginEngineView),
      models,
      ...(disabledIds.length ? { defaultModelAllowed: false } : {}),
      permissionModes,
      defaultPermissionMode: isPluginEnginePermissionModeId(view.defaultPermissionMode) ? view.defaultPermissionMode : 'ask',
      ...(view.hostToolsOnly === true ? { hostToolsOnly: true as const } : {}),
      remoteUse: {
        supported: remoteUse.supported === true,
        enabled: remoteUse.enabled === true,
        ...(typeof remoteUse.shareSupported === 'boolean' ? { shareSupported: remoteUse.shareSupported } : {}),
      },
      ...(hostModelRouting ? { hostModelRouting } : {}),
      ...(view.hostModelRoutingDeclared === true ? { hostModelRoutingDeclared: true as const } : {}),
    };
    if (view.boundByokModels !== undefined) return [];
    if (!hostModelRouting) delete offered.hostModelRouting;
    if (view.hostModelRoutingDeclared !== true) delete offered.hostModelRoutingDeclared;
    if (view.standaloneProvider !== true) delete offered.standaloneProvider;
    delete offered.byokModelRelay;
    delete offered.hidden;
    delete offered.suspended;
    delete offered.declaredName;
    delete offered.disabledModels;
    return isPluginEngineOfferedRemotely(offered) ? [offered] : [];
  });
}

export const PLUGIN_ENGINE_SETTINGS_PARAM = 'pluginEngine';

export function pluginEngineSettingsPath(key: string): string {
  const params = new URLSearchParams({ tab: 'providers', [PLUGIN_ENGINE_SETTINGS_PARAM]: key });
  return `/settings?${params.toString()}`;
}

// eslint-disable-next-line no-control-regex
const HOST_PROVIDER_ID_RE = /^[^\s\u0000-\u001f\u007f@]{1,128}$/;

export function pluginEngineProviderId(key: string): string {
  return `${PLUGIN_ENGINE_PROVIDER_PREFIX}${key}`;
}

export function pluginEngineHostRoutedProviderId(key: string, hostProviderId: string): string {
  return `${PLUGIN_ENGINE_PROVIDER_PREFIX}${key}@${hostProviderId}`;
}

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

export function listedPluginEngine<T extends { engine: Pick<PluginEngineView, 'models' | 'providerId'>; modelId: string }>(
  active: T | null,
): T | null {
  if (!active || active.engine.models.length > 0 || pluginEngineHostProviderIdFromProviderId(active.engine.providerId)) return active;
  return { ...active, modelId: PLUGIN_ENGINE_DEFAULT_MODEL };
}

export function isPluginEngineKind(kind: unknown): kind is typeof PLUGIN_ENGINE_AGENT_KIND {
  return kind === PLUGIN_ENGINE_AGENT_KIND;
}

export function isPluginEngineSwitchSourceAllowed(source: string | null | undefined): boolean {
  return source !== 'review';
}

export function isPluginEngineSelectable(
  engine: Pick<PluginEngineView, 'availability' | 'suspended'>,
): boolean {
  return engine.availability.state !== 'unavailable' && engine.suspended !== true;
}

function hasHostModelRouting(engine: Pick<PluginEngineView, 'hostModelRouting'>): boolean {
  return Boolean(engine.hostModelRouting?.protocols.length);
}

const BYOK_HOST_PROVIDER_CATEGORY = 'byok';

type HostModelProviderIdentity = { auth?: { native?: string | null } };

export function isHostModelXaiSubscription(providerId: string, provider?: HostModelProviderIdentity | null): boolean {
  return provider ? provider.auth?.native === 'xai' : hasXaiHostProviderId(providerId);
}

function hasXaiHostProviderId(id: string): boolean {
  return id === 'xai' || id.startsWith('xai-') || id.startsWith('xai~');
}

export function stripXaiSubscriptionModelPrefix(modelId: string, providerId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith('xai/')) return trimmed.slice('xai/'.length);
  if (trimmed.startsWith('x-ai/')) return trimmed.slice('x-ai/'.length);
  if (trimmed.startsWith(`${providerId}/`)) return trimmed.slice(providerId.length + 1);
  return trimmed;
}

export function xaiSubscriptionModelAliases(modelId: string, providerId: string): string[] {
  const id = stripXaiSubscriptionModelPrefix(modelId, providerId);
  return [modelId, id, `xai/${id}`, `x-ai/${id}`, `${providerId}/${id}`];
}

export function matchesHostModelProviderAllowlist(
  providers: readonly string[] | undefined,
  providerId: string,
  categories: { enterpriseByok?: boolean; xai?: () => boolean },
): boolean {
  return !providers?.length || providers.some(slug =>
    slug === BYOK_HOST_PROVIDER_CATEGORY ? categories.enterpriseByok === true
      : slug === providerId || (slug === 'xai' && categories.xai?.() === true));
}

export function supportsPluginEngineHostProvider(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  hostProviderId: string,
  isXaiSubscription: (id: string) => boolean = hasXaiHostProviderId,
): boolean {
  const routing = engine.hostModelRouting;
  if (engine.boundByokModels !== undefined && !engine.boundByokModels[hostProviderId]?.length) return false;
  if (hostProviderId.startsWith('byok-')) {
    return engine.byokModelRelay === true && routing?.protocols.includes('anthropic-messages') === true
      && matchesHostModelProviderAllowlist(routing.providers, hostProviderId, { enterpriseByok: true });
  }
  if (isXaiSubscription(hostProviderId) && !routing?.protocols.includes('openai-responses')) return false;
  return !!routing?.protocols.length && (!routing.providers?.includes(BYOK_HOST_PROVIDER_CATEGORY)
    || matchesHostModelProviderAllowlist(routing.providers, hostProviderId, { xai: () => isXaiSubscription(hostProviderId) }));
}

export function supportsPluginEngineHostModel(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  providerId: string,
  modelId: string,
  isXaiSubscription?: (id: string) => boolean,
): boolean {
  return supportsPluginEngineHostProvider(engine, providerId, isXaiSubscription)
    && (engine.boundByokModels === undefined || engine.boundByokModels[providerId]?.includes(modelId) === true);
}

export function isPureHostRoutedPluginEngine(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'hostModelRoutingDeclared' | 'accounts' | 'standaloneProvider' | 'boundByokModels'> & {
    models: readonly unknown[];
    disabledModels?: readonly unknown[];
  },
): boolean {
  if (engine.boundByokModels !== undefined) return true;
  if (engine.accounts || engine.standaloneProvider) return false;
  if (engine.models.length > 0 || (engine.disabledModels?.length ?? 0) > 0) return false;
  return Boolean(engine.hostModelRouting?.protocols.length || engine.hostModelRoutingDeclared);
}

export function offersOriginalSessions(engine: PluginEngineView): boolean {
  return !engine.accountProviderOf && !engine.suspended && engine.availability.state !== 'unavailable'
    && !isPureHostRoutedPluginEngine(engine);
}

export function isByokRelayOnlyPluginEngine(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'models' | 'byokModelRelay' | 'hostModelRoutingDeclared' | 'accounts' | 'standaloneProvider' | 'disabledModels' | 'boundByokModels'>,
): boolean {
  const protocols = engine.hostModelRouting?.protocols;
  return engine.boundByokModels !== undefined || engine.byokModelRelay === true && isPureHostRoutedPluginEngine(engine)
    && !engine.hostModelRouting?.providers?.some(provider => provider !== BYOK_HOST_PROVIDER_CATEGORY)
    && Boolean(protocols?.length && protocols.every(protocol => protocol === 'anthropic-messages'));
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
  return hasXaiHostProviderId(providerId);
}

function outboundApiProtocols(api: string | null | undefined): readonly string[] {
  if (!api) return [];
  return api === 'openai-completions' ? ['openai-completions', 'openai-chat'] : [api];
}

export type HostRoutedPluginEngineCandidate = Pick<
  PluginEngineView,
  'key' | 'availability' | 'suspended' | 'hidden' | 'accountProviderOf' | 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'
> & { deviceId?: string | null };

export function matchingHostRoutedPluginHarnesses<T extends HostRoutedPluginEngineCandidate>(
  engines: readonly T[],
  entry: {
    providerId: string;
    modelId?: string;
    capabilities: Partial<Record<string, { outboundApi?: string | null; nativeApi?: string | null; wireModelId?: string | null }>>;
  },
  deviceId?: string | null,
  provider?: { source?: string; auth?: { native?: string | null }; byokPluginBindingInvalid?: true; byokPluginModels?: readonly { id: string; byokPluginEngine?: { wireProtocol: string } }[] } | null,
): T[] {
  if (deviceId != null) return [];
  const isByok = entry.providerId.startsWith('byok-');
  if (isByok ? provider?.source !== 'organization' : !isSupportedHostModelProxyProvider(entry.providerId, provider)) return [];
  const entryProtocols = new Set<string>();
  for (const cap of Object.values(entry.capabilities)) {
    for (const protocol of outboundApiProtocols(cap?.outboundApi)) {
      entryProtocols.add(protocol);
    }
  }
  if (!isByok && entryProtocols.size === 0) return [];
  const isXaiSubscription = () => isHostModelXaiSubscription(entry.providerId, provider);
  return engines.filter((engine) => {
    if (engine.deviceId) return false;
    if (engine.accountProviderOf || engine.key.includes('~')) return false;
    if (!isPluginEngineSelectable(engine) || engine.hidden === true) return false;
    if (isByok) {
      if (engine.boundByokModels !== undefined) {
        if (provider?.byokPluginBindingInvalid) return false;
        const modelId = entry.modelId ?? '';
        return provider?.byokPluginModels?.some(model => model.id === modelId && model.byokPluginEngine?.wireProtocol === 'anthropic-messages') === true
          && supportsPluginEngineHostModel(engine, entry.providerId, modelId);
      }
      return entry.capabilities['claude-code']?.outboundApi === 'anthropic-messages'
        && supportsPluginEngineHostModel(engine, entry.providerId, entry.capabilities['claude-code']?.wireModelId ?? entry.modelId ?? '');
    }
    if (engine.boundByokModels !== undefined) return false;
    const routing = engine.hostModelRouting;
    if (!routing || !matchesHostModelProviderAllowlist(routing.providers, entry.providerId, { xai: isXaiSubscription })) return false;
    return routing.protocols.some((protocol) => entryProtocols.has(protocol)
      && (!isXaiSubscription() || protocol === 'openai-responses'));
  });
}

function matchesHostRoutedOutboundApi(
  supported: readonly string[],
  providerId: string | undefined,
  api: string | null | undefined,
): boolean {
  if (providerId && isHostModelXaiSubscription(providerId) && api !== 'openai-responses') return false;
  return outboundApiProtocols(api).some(protocol => supported.includes(protocol));
}

function pickHostRoutedPluginHarnessCapability<
  TCap extends { outboundApi?: string | null; wireModelId?: string | null },
>(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  entry: {
    providerId?: string;
    capabilities: Partial<Record<string, TCap>>;
  },
  preferredAgent?: string | null,
): TCap | undefined {
  if (entry.providerId?.startsWith('byok-')) {
    return supportsPluginEngineHostProvider(engine, entry.providerId) ? entry.capabilities['claude-code'] : undefined;
  }
  const supported = engine.hostModelRouting?.protocols;
  if (!supported?.length) return undefined;
  const matches = (cap: TCap | undefined): boolean =>
    Boolean(cap && matchesHostRoutedOutboundApi(supported, entry.providerId, cap.outboundApi));
  if (preferredAgent) {
    const preferred = entry.capabilities[preferredAgent];
    if (matches(preferred)) return preferred;
  }
  for (const agent of ['codex', 'pi', 'claude-code']) {
    const cap = entry.capabilities[agent];
    if (matches(cap)) return cap;
  }
  for (const cap of Object.values(entry.capabilities)) {
    if (matches(cap)) return cap;
  }
  return undefined;
}

export function resolveHostRoutedPluginHarnessModelId(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  entry: {
    providerId?: string;
    modelId: string;
    capabilities: Partial<Record<string, { outboundApi?: string | null; wireModelId?: string | null }>>;
  },
  preferredAgent?: string | null,
  fallbackModelId?: string | null,
): string {
  if (entry.providerId?.startsWith("byok-") && engine.boundByokModels !== undefined) return entry.modelId;
  const matched = pickHostRoutedPluginHarnessCapability(engine, entry, preferredAgent);
  if (matched) {
    if (entry.providerId && isHostModelXaiSubscription(entry.providerId)) {
      return matched.wireModelId ?? entry.modelId;
    }
    if (preferredAgent && matched === entry.capabilities[preferredAgent]) {
      return matched.wireModelId ?? fallbackModelId ?? entry.modelId;
    }
    return matched.wireModelId ?? entry.modelId;
  }
  return fallbackModelId ?? entry.modelId;
}

export function resolveHostRoutedPluginHarnessModelIds(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  entry: {
    providerId?: string;
    modelId: string;
    recommended?: string | null;
    candidates?: readonly string[];
    capabilities: Partial<Record<string, { outboundApi?: string | null; wireModelId?: string | null }>>;
  },
): Array<{ agent: string | null; modelId: string }> {
  const orderedAgents: string[] = [];
  const pushAgent = (agent: string | null | undefined) => {
    if (agent && entry.capabilities[agent] && !orderedAgents.includes(agent)) {
      orderedAgents.push(agent);
    }
  };
  pushAgent(entry.recommended);
  for (const agent of entry.candidates ?? []) pushAgent(agent);
  for (const agent of Object.keys(entry.capabilities)) pushAgent(agent);

  const seen = new Set<string>();
  const resolved: Array<{ agent: string | null; modelId: string }> = [];
  for (const agent of orderedAgents) {
    const cap = entry.capabilities[agent];
    const modelId = resolveHostRoutedPluginHarnessModelId(
      engine,
      entry,
      agent,
      cap?.wireModelId ?? entry.modelId,
    );
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    resolved.push({ agent, modelId });
  }
  if (resolved.length === 0) {
    const fallback = resolveHostRoutedPluginHarnessModelId(engine, entry, entry.recommended, entry.modelId);
    if (fallback) resolved.push({ agent: entry.recommended ?? null, modelId: fallback });
  }
  return resolved;
}

export function resolveHostRoutedPluginHarnessEfforts(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  entry: {
    providerId?: string;
    capabilities: Partial<
      Record<
        string,
        {
          outboundApi?: string | null;
          wireModelId?: string | null;
          efforts?: readonly string[];
          defaultEffort?: string | null;
        }
      >
    >;
  },
  preferredAgent?: string | null,
): { efforts: PluginEngineEffort[]; defaultEffort: PluginEngineEffort | '' } {
  const supported = engine.hostModelRouting?.protocols;
  if (!supported?.length) return { efforts: [], defaultEffort: '' };
  const effortSet = new Set<PluginEngineEffort>();
  for (const cap of Object.values(entry.capabilities)) {
    if (!cap || !matchesHostRoutedOutboundApi(supported, entry.providerId, cap.outboundApi)) continue;
    for (const effort of cap.efforts ?? []) {
      if (isPluginEngineEffort(effort)) effortSet.add(effort);
    }
  }
  const efforts = PLUGIN_ENGINE_EFFORTS.filter((effort) => effortSet.has(effort));
  const matched = pickHostRoutedPluginHarnessCapability(engine, entry, preferredAgent);
  const declaredDefault = matched?.defaultEffort;
  const defaultEffort = isPluginEngineEffort(declaredDefault) && efforts.includes(declaredDefault)
    ? declaredDefault
    : '';
  return { efforts, defaultEffort };
}

const HOST_ROUTED_PLUGIN_AGENT_ORDER: readonly AgentKind[] = ['codex', 'pi', 'claude-code'];

export function stripHostRoutedModelPrefix(modelId: string, hostProviderId: string, isXai: boolean): string {
  const trimmed = modelId.trim();
  if (isXai) {
    if (trimmed.startsWith('xai/')) return trimmed.slice('xai/'.length);
    if (trimmed.startsWith('x-ai/')) return trimmed.slice('x-ai/'.length);
    if (trimmed.startsWith(`${hostProviderId}/`)) return trimmed.slice(hostProviderId.length + 1);
    return trimmed;
  }
  if (trimmed.startsWith(`${hostProviderId}/`)) return trimmed.slice(hostProviderId.length + 1);
  if (hostProviderId.startsWith('custom:')) {
    const storedId = hostProviderId.slice('custom:'.length);
    if (storedId && trimmed.startsWith(`${storedId}/`)) return trimmed.slice(storedId.length + 1);
  }
  return trimmed;
}

function defaultHostRoutedAgentProtocol(agent: AgentKind): GhostHarnessModelProtocol | null {
  if (agent === 'codex') return 'openai-responses';
  if (agent === 'claude-code') return 'anthropic-messages';
  return null;
}

export interface ResolvedHostRoutedPluginProviderModel {
  agent: AgentKind;
  agents: AgentKind[];
  model: CatalogModel | undefined;
  wireModelId: string;
  efforts: PluginEngineEffort[];
}

function isPluginHostModelSelectable(
  model: CatalogModel,
  options?: Parameters<typeof isModelSelectableForNewRoute>[1],
): boolean {
  return isModelSelectableForNewRoute(model, options) && model.interfaceUnavailable !== true;
}

function findHostRoutedCatalogEntry(
  listed: readonly CatalogModel[],
  view: ProviderView,
  trimmedModel: string,
  stripped: string,
  isXai: boolean,
): { model: CatalogModel; matchedInterface?: ModelInterfaceSnapshot } | undefined {
  const byCatalogId = listed.find(
    (item) => item.id === trimmedModel || stripHostRoutedModelPrefix(item.id, view.id, isXai) === stripped,
  );
  if (byCatalogId) return { model: byCatalogId };
  for (const item of listed) {
    const matchedInterface = [item.selectedInterface, ...(item.availableInterfaces ?? [])].find(
      (iface) => iface?.wireModelId === trimmedModel || iface?.wireModelId === stripped,
    );
    if (matchedInterface) return { model: item, matchedInterface };
  }
  return undefined;
}

export function resolveHostRoutedPluginProviderModel(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>,
  view: ProviderView,
  modelId: string,
): ResolvedHostRoutedPluginProviderModel | null {
  const trimmedModel = modelId.trim();
  if (!trimmedModel || trimmedModel === PLUGIN_ENGINE_DEFAULT_MODEL) return null;
  if (!view.connected || view.suspended || view.removed || view.subscriptionPoolAlias) return null;

  const isByok = view.id.startsWith('byok-');
  if (isByok) {
    if (view.source !== 'organization' || view.access?.kind !== 'managed') return null;
    if (engine.boundByokModels !== undefined) {
      if (view.byokPluginBindingInvalid) return null;
      const byokModel = view.byokPluginModels?.find(
        (item) => item.id === trimmedModel && item.byokPluginEngine?.wireProtocol === 'anthropic-messages',
      );
      if (!byokModel || !isPluginHostModelSelectable(byokModel) || !supportsPluginEngineHostModel(engine, view.id, trimmedModel)) return null;
      const model = view.models['claude-code']?.find((item) => item.id === trimmedModel);
      return {
        agent: 'claude-code',
        agents: ['claude-code'],
        model,
        wireModelId: trimmedModel,
        efforts: byokMessagesEffortOptions(byokModel).efforts.filter(isPluginEngineEffort),
      };
    }
    if (!supportsPluginEngineHostModel(engine, view.id, trimmedModel)) return null;
    const routing = view.routing?.['claude-code'];
    if (routing?.disabled || routing?.wireProtocol !== 'anthropic-messages') return null;
    const model = view.models['claude-code']?.find((item) => item.id === trimmedModel);
    if (!model || !isPluginHostModelSelectable(model)) return null;
    return {
      agent: 'claude-code',
      agents: ['claude-code'],
      model,
      wireModelId: trimmedModel,
      efforts: (model?.efforts ?? []).filter(isPluginEngineEffort),
    };
  }

  if (engine.boundByokModels !== undefined) return null;
  if (!isSupportedHostModelProxyProvider(view.id, view)) return null;
  const isXai = isHostModelXaiSubscription(view.id, view);
  if (!supportsPluginEngineHostModel(engine, view.id, trimmedModel, () => isXai)) return null;
  if (!matchesHostModelProviderAllowlist(engine.hostModelRouting?.providers, view.id, { xai: () => isXai })) return null;
  const supported = new Set<string>(engine.hostModelRouting?.protocols ?? []);
  if (supported.size === 0) return null;

  const stripped = stripHostRoutedModelPrefix(trimmedModel, view.id, isXai);
  if (isXai) {
    if (!supported.has('openai-responses')) return null;
    const matches: { agent: AgentKind; model: CatalogModel }[] = [];
    let anyListedOnView = false;
    for (const agent of HOST_ROUTED_PLUGIN_AGENT_ORDER) {
      const listed = view.models[agent] ?? [];
      if (listed.length > 0) anyListedOnView = true;
      if (view.routing?.[agent]?.disabled) continue;
      const entry = findHostRoutedCatalogEntry(listed, view, trimmedModel, stripped, true);
      if (!entry || !isPluginHostModelSelectable(entry.model, { userProvider: view.source === 'user' })) continue;
      matches.push({ agent, model: entry.model });
    }
    if (matches.length > 0) {
      const effortSet = new Set<PluginEngineEffort>();
      for (const match of matches) {
        for (const effort of match.model.efforts ?? []) {
          if (isPluginEngineEffort(effort)) effortSet.add(effort);
        }
      }
      return {
        agent: matches[0].agent,
        agents: matches.map((match) => match.agent),
        model: matches[0].model,
        wireModelId: stripped,
        efforts: PLUGIN_ENGINE_EFFORTS.filter((effort) => effortSet.has(effort)),
      };
    }
    if (anyListedOnView) return null;
    return {
      agent: 'codex',
      agents: ['codex'],
      model: undefined,
      wireModelId: stripped,
      efforts: [],
    };
  }

  const matches: { agent: AgentKind; model: CatalogModel }[] = [];
  let anyListedOnView = false;
  let listedAnywhere = false;
  for (const agent of HOST_ROUTED_PLUGIN_AGENT_ORDER) {
    const listed = view.models[agent] ?? [];
    if (listed.length > 0) anyListedOnView = true;
    const entry = findHostRoutedCatalogEntry(listed, view, trimmedModel, stripped, false);
    if (!entry) continue;
    listedAnywhere = true;
    if (view.routing?.[agent]?.disabled) continue;
    if (!isPluginHostModelSelectable(entry.model, { userProvider: view.source === 'user' })) continue;
    const protocolModel = entry.matchedInterface
      ? {
          ...entry.model,
          ...(entry.matchedInterface.api
            ? { api: entry.matchedInterface.api, piApi: entry.matchedInterface.api }
            : entry.matchedInterface.route?.wireProtocol
              ? { api: undefined, piApi: undefined }
              : {}),
          ...(entry.matchedInterface.route ? { route: entry.matchedInterface.route } : {}),
        }
      : entry.model;
    const outbound = modelProtocolComparison(view, { [agent]: protocolModel }).forAgent(agent)?.outbound
      ?? view.routing?.[agent]?.wireProtocol
      ?? defaultHostRoutedAgentProtocol(agent);
    if (!outbound || !outboundApiProtocols(outbound).some((protocol) => supported.has(protocol))) continue;
    matches.push({ agent, model: entry.model });
  }
  if (matches.length > 0) {
    const effortSet = new Set<PluginEngineEffort>();
    for (const match of matches) {
      for (const effort of match.model.efforts ?? []) {
        if (isPluginEngineEffort(effort)) effortSet.add(effort);
      }
    }
    return {
      agent: matches[0].agent,
      agents: matches.map((match) => match.agent),
      model: matches[0].model,
      wireModelId: stripped,
      efforts: PLUGIN_ENGINE_EFFORTS.filter((effort) => effortSet.has(effort)),
    };
  }
  if (!anyListedOnView && !listedAnywhere) {
    const fallbackAgents: AgentKind[] = [];
    for (const agent of HOST_ROUTED_PLUGIN_AGENT_ORDER) {
      const route = view.routing?.[agent];
      if (!route || route.disabled) continue;
      const outbound = route.wireProtocol ?? defaultHostRoutedAgentProtocol(agent);
      if (!outbound || !outboundApiProtocols(outbound).some((protocol) => supported.has(protocol))) continue;
      fallbackAgents.push(agent);
    }
    if (fallbackAgents.length > 0) {
      return {
        agent: fallbackAgents[0],
        agents: fallbackAgents,
        model: undefined,
        wireModelId: stripped,
        efforts: [],
      };
    }
  }
  return null;
}

export function inheritedSessionSpeed(
  agentKind: string | null | undefined,
  fastMode: boolean | 'ultrafast' | undefined,
): { fastMode?: boolean | 'ultrafast'; carriedFastMode?: boolean | 'ultrafast' } {
  return agentKind === 'acp' ? { carriedFastMode: fastMode } : { fastMode };
}

export interface PluginEngineCatalogModel {
  id: string;
  efforts?: readonly string[];
  speeds?: readonly string[];
}

export interface PluginEngineCatalogCandidate {
  providerId: string;
  available: boolean;
  models: readonly PluginEngineCatalogModel[];
}

export interface InheritedPluginEngineSelection {
  providerId: string;
  model: string;
  effort?: PluginEngineEffort;
}

type ParsedPluginEngineStorage =
  | { kind: 'public'; ghostId: string }
  | { kind: 'local'; ghostId: string }
  | { kind: 'org'; org: string; ghostId: string };

function parsePluginEngineStorage(storagePart: string): ParsedPluginEngineStorage | null {
  if (storagePart.startsWith('_root__')) {
    const ghostId = storagePart.slice('_root__'.length);
    return ghostId ? { kind: 'public', ghostId } : null;
  }
  if (storagePart.startsWith('_ns__')) {
    const rest = storagePart.slice('_ns__'.length);
    const separator = rest.indexOf('__');
    if (separator <= 0 || separator + 2 >= rest.length || rest.indexOf('__', separator + 2) !== -1) {
      return null;
    }
    const namespace = rest.slice(0, separator);
    const ghostId = rest.slice(separator + 2);
    return namespace === 'local'
      ? { kind: 'local', ghostId }
      : { kind: 'org', org: namespace, ghostId };
  }
  return storagePart ? { kind: 'public', ghostId: storagePart } : null;
}

function parsePluginEngineIdentity(providerId: string): { storage: ParsedPluginEngineStorage; suffix: string } | null {
  const key = pluginEngineKeyFromProviderId(providerId);
  if (!key) return null;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  const hostSuffix = hostProviderId ? `@${hostProviderId}` : '';
  const separator = key.lastIndexOf(':');
  if (separator <= 0 || separator >= key.length - 1) return null;
  const storage = parsePluginEngineStorage(key.slice(0, separator));
  const rawHarness = key.slice(separator + 1);
  if (!storage || !rawHarness) return null;
  return { storage, suffix: `${rawHarness}${hostSuffix}` };
}

function isCompatibleFallbackPluginStorage(
  caller: ParsedPluginEngineStorage,
  candidate: ParsedPluginEngineStorage,
): boolean {
  if (caller.ghostId !== candidate.ghostId) return false;
  if (caller.kind === 'org' || candidate.kind === 'org') {
    return caller.kind === 'org' && candidate.kind === 'org' && caller.org === candidate.org;
  }
  return true;
}

export function matchPluginEngineByProviderId<T extends { providerId: string }>(
  candidates: readonly T[],
  callerProviderId: string | null | undefined,
  options?: { allowFallbackKey?: boolean },
): T | undefined {
  const targetId = typeof callerProviderId === 'string' ? callerProviderId.trim() : '';
  if (!targetId || !pluginEngineKeyFromProviderId(targetId)) return undefined;
  const exact = candidates.find((candidate) => candidate.providerId === targetId);
  if (exact || !options?.allowFallbackKey) return exact;
  const caller = parsePluginEngineIdentity(targetId);
  if (!caller) return undefined;
  const sameEngine = candidates.filter((candidate) => {
    const parsed = parsePluginEngineIdentity(candidate.providerId);
    return parsed !== null
      && parsed.storage.ghostId === caller.storage.ghostId
      && parsed.suffix === caller.suffix;
  });
  if (sameEngine.length !== 1) return undefined;
  const sole = parsePluginEngineIdentity(sameEngine[0]!.providerId)!;
  return isCompatibleFallbackPluginStorage(caller.storage, sole.storage) ? sameEngine[0] : undefined;
}

export function pluginEngineCatalogCandidateFromView(view: PluginEngineView): PluginEngineCatalogCandidate {
  const available = isPluginEngineSelectable(view)
    && view.boundByokModels === undefined
    && !isPureHostRoutedPluginEngine(view)
    && (view.defaultModelAllowed !== false || view.models.length > 0);
  const disabled = view.disabledModels?.length ? new Set(view.disabledModels.map((item) => item.id)) : null;
  const models: PluginEngineCatalogModel[] = [
    ...(view.defaultModelAllowed === false || disabled?.has(PLUGIN_ENGINE_DEFAULT_MODEL)
      ? []
      : [{ id: PLUGIN_ENGINE_DEFAULT_MODEL }]),
    ...view.models
      .filter((model) => !disabled?.has(model.id))
      .map((model) => ({
        id: model.id,
        ...(model.efforts?.length ? { efforts: model.efforts } : {}),
        ...(model.speeds?.length ? { speeds: model.speeds } : {}),
      })),
  ];
  return { providerId: view.providerId, available, models };
}

export function findPluginEngineCatalogModel(
  models: readonly PluginEngineCatalogModel[],
  modelId: string,
): PluginEngineCatalogModel | undefined {
  let fallback: PluginEngineCatalogModel | undefined;
  for (const item of models) {
    if (!item || typeof item !== 'object' || item.id !== modelId) continue;
    if ((Array.isArray(item.efforts) && item.efforts.length > 0) || (Array.isArray(item.speeds) && item.speeds.length > 0)) {
      return item;
    }
    fallback ??= item;
  }
  return fallback;
}

export function resolveInheritedPluginEngineSelection(params: {
  callerProviderId: string | null | undefined;
  callerModel?: string | null;
  callerEffort?: string | null;
  requestedModel?: string;
  requestedEffort?: string;
  requestedFast?: boolean | 'ultrafast';
  requireSupportedEffort?: boolean;
  requireSupportedFast?: boolean;
  candidates: readonly PluginEngineCatalogCandidate[];
  allowFallbackKey: boolean;
}): InheritedPluginEngineSelection | null {
  if (!Array.isArray(params.candidates)) return null;
  const availableCandidates = params.candidates.filter(
    (candidate): candidate is PluginEngineCatalogCandidate =>
      Boolean(candidate)
      && typeof candidate === 'object'
      && candidate.available === true
      && typeof candidate.providerId === 'string'
      && Array.isArray(candidate.models)
      && pluginEngineKeyFromProviderId(candidate.providerId) !== null,
  );
  const matched = matchPluginEngineByProviderId(availableCandidates, params.callerProviderId, {
    allowFallbackKey: params.allowFallbackKey,
  });
  if (!matched) return null;

  const validModels = matched.models.filter(
    (item): item is PluginEngineCatalogModel =>
      Boolean(item) && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0,
  );
  const callerModel = params.callerModel?.trim() || '';
  let selectedEntry: PluginEngineCatalogModel | undefined;
  if (params.requestedModel !== undefined) {
    const trimmed = params.requestedModel.trim();
    if (!trimmed) return null;
    selectedEntry = findPluginEngineCatalogModel(validModels, trimmed);
  } else {
    selectedEntry = (callerModel ? findPluginEngineCatalogModel(validModels, callerModel) : undefined)
      ?? findPluginEngineCatalogModel(validModels, PLUGIN_ENGINE_DEFAULT_MODEL);
  }
  if (!selectedEntry) return null;

  if (params.requireSupportedFast && params.requestedFast !== undefined) {
    const speeds = normalizeModelSpeeds(selectedEntry.speeds);
    if (!offersFastMode(speeds, params.requestedFast)) return null;
  }

  const offeredEfforts = Array.isArray(selectedEntry.efforts)
    ? selectedEntry.efforts.filter(isPluginEngineEffort)
    : [];
  let effort: PluginEngineEffort | undefined;
  if (params.requestedEffort !== undefined) {
    if (isPluginEngineEffort(params.requestedEffort) && offeredEfforts.includes(params.requestedEffort)) {
      effort = params.requestedEffort;
    } else if (params.requireSupportedEffort) {
      return null;
    }
  } else if (
    callerModel
    && selectedEntry.id === callerModel
    && isPluginEngineEffort(params.callerEffort)
    && offeredEfforts.includes(params.callerEffort)
  ) {
    effort = params.callerEffort;
  }

  return {
    providerId: matched.providerId,
    model: selectedEntry.id,
    ...(effort ? { effort } : {}),
  };
}
