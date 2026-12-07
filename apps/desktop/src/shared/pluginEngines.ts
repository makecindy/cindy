/**
 * Plugin-provided task engines as the Desktop renderer sees them
 * (docs/plans/acp-plugin-bridge.md). The engines run on the computer that has the plugin; a
 * phone controlling it reads the same list through the LIST invoke on the device-link allowlist.
 */

export const PLUGIN_ENGINE_AGENT_KIND = 'acp' as const;
export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';
/** Model value that lets the engine keep its own default (used until it reported its models). */
export const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';

/** A harness-controlled default can resolve to any model, including one the user turned off. */
export function isPluginEngineModelDisabled(model: string, disabledModels?: readonly string[]): boolean {
  return !!disabledModels?.length
    && (model === PLUGIN_ENGINE_DEFAULT_MODEL || disabledModels.includes(model));
}

export const PLUGIN_ENGINES_INVOKE = {
  LIST: 'maker:list-plugin-engines',
  USAGE: 'maker:get-plugin-engine-usage',
  /** Ask engine plugins to republish their models (per-plugin cooldown in main). */
  REFRESH: 'maker:refresh-plugin-engines',
  /**
   * Opens or closes one engine of this computer for the owner's other computers. Local window
   * only: it is not on the device-link allowlist, another computer cannot flip it.
   */
  SET_REMOTE_USE: 'maker:set-plugin-engine-remote-use',
  /**
   * Renames, hides or turns off one engine of this computer, or turns some of its models off
   * (Settings → Model providers). Local window only, like SET_REMOTE_USE.
   */
  SET_PREFS: 'maker:set-plugin-engine-prefs',
} as const;

export const PLUGIN_ENGINES_PUSH = {
  CHANGED: 'maker:plugin-engines-changed',
} as const;

/** Reasoning levels a plugin engine can offer, low → high (Cindy level ids; see plugin-protocol). */
export const PLUGIN_ENGINE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PluginEngineEffort = (typeof PLUGIN_ENGINE_EFFORTS)[number];

export function isPluginEngineEffort(value: unknown): value is PluginEngineEffort {
  return typeof value === 'string' && (PLUGIN_ENGINE_EFFORTS as readonly string[]).includes(value);
}

/** Live facts for the local settings page only. */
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
  /** Levels the engine offers for this model, low → high; absent = no selectable level. */
  efforts?: PluginEngineEffort[];
  /** Default for a new task, including the provider's saved override (one of `efforts`). */
  defaultEffort?: PluginEngineEffort;
  /** With an override, the original plugin default. Null means the plugin declared no level. */
  declaredDefaultEffort?: PluginEngineEffort | null;
}

/**
 * Permission modes of a plugin engine: Cindy's generic Ask each time / Full access, or the agent's
 * own modes (named like Cindy's built-in ones) followed by Full access.
 */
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
}

export interface PluginEnginePermissionMode {
  id: PluginEnginePermissionModeId;
  displayName: string;
  description?: string;
}

/** A local task, or one running on a borrowed engine under a device-scoped binding. */
export type PluginEngineUsageTask = { sessionId: string } & (
  | { hosted?: false }
  | { hosted: true; hostedForDeviceId?: string }
);

export interface PluginEngineView {
  reportsUsage?: true;
  /** `<pluginInstance>:<harnessId>`. */
  key: string;
  /** Task `providerId` for this engine: `acp-plugin:<key>`. */
  providerId: string;
  ghostId: string;
  harnessId: string;
  /** Localized by the main process. */
  name: string;
  harnessBrand?: 'antigravity';
  description?: string;
  /** The providing plugin's icon as a data URL; absent = the generic engine mark. */
  iconDataUrl?: string;
  availability: {
    state: 'available' | 'unavailable' | 'unknown';
    reason?: string;
    /** Plugin-provided hint, e.g. how to install the CLI. */
    message?: string;
    version?: string;
  };
  /** Models the agent offered the last time a task ran on it; empty until then. */
  models: PluginEngineModel[];
  /**
   * False when a shared engine's model range restricts models and excludes `default` (for example,
   * the member's allowed model list is `[]` or a specific subset). Prevents pickers and detail views
   * from synthesizing a fallback `default` entry when `models` was filtered to empty.
   */
  defaultModelAllowed?: boolean;
  permissionModes: PluginEnginePermissionMode[];
  /** The mode a new task starts in (the agent's own default mode, else 'ask'). */
  defaultPermissionMode: PluginEnginePermissionModeId;
  /**
   * Use from the owner's other computers (the agent runs on the computer that has the plugin,
   * files and commands stay on the task's computer). `supported`: the plugin offers that mode for
   * this engine; `enabled`: the user opened it on that computer; `shareSupported`: the plugin also
   * isolates sharer-local skills/config (`guestWorkspace`) so this engine can be shared across
   * accounts. Absent on a computer running a Cindy version from before this existed; read it as
   * not offered.
   */
  remoteUse?: { supported: boolean; enabled: boolean; shareSupported?: boolean };
  /** The engine can run same-account remote application tasks using only their MCP server. */
  hostToolsOnly?: true;
  /**
   * What the user set for this engine on its own computer (Settings → Model providers). All four
   * are absent until the user changes something, and on a Cindy version from before they existed.
   *
   * `hidden`: left out of the model pickers of tasks on that computer; tasks already on it and
   * automations go on. `suspended`: turned off there, so `availability.state` is 'unavailable'
   * and nothing new can start on it (readers that do not know the flag already treat it that way).
   * A model the user turned off is not in `models`. A display name the user gave replaces `name`.
   */
  hidden?: true;
  suspended?: true;
  /** The name the plugin declares, when `name` is the user's own. Not sent to phones or other computers. */
  declaredName?: string;
  /** The models the user turned off, as the engine lists them. Not sent to phones or other computers. */
  disabledModels?: PluginEngineModel[];
  reportedModelDetails?: PluginEngineReportedModelDetails[];
  /** Explicit per-model reasoning defaults, for settings on this computer. */
  modelEfforts?: Readonly<Partial<Record<string, PluginEngineEffort>>>;
  /**
   * 2026-11-23 (subscription-account-pools.md 插件引擎的账号): the plugin reports this engine's
   * account; with sign-in methods, Cindy can add accounts to it. Absent on older hosts and plugins.
   */
  accounts?: { methods: Array<{ id: string; label: string; kind: 'browser' | 'secret'; secretLabel?: string }> };
  /**
   * A provider the user took accounts out of this engine into: `key` is `<engine key>~<suffix>`
   * and this names the engine it runs. Absent for the engine itself.
   */
  accountProviderOf?: string;
  /**
   * Present when this plugin harness can consume Cindy's host model providers and account pools
   * through a single-session loopback proxy instead of managing its own sign-in.
   */
  byokModelRelay?: true;
  hostModelRouting?: {
    protocols: Array<'openai-responses' | 'openai-chat' | 'anthropic-messages'>;
    providers?: string[];
  };
  /**
   * True when the harness declared host model routing statically in its manifest (or at runtime),
   * preserved even while the external CLI is unavailable so Settings → Model Providers never lists
   * pure harnesses as standalone providers.
   */
  hostModelRoutingDeclared?: true;
  standaloneProvider?: true;
}

/** One change to an engine's settings; only the fields present are changed. */
export interface PluginEnginePrefsInput {
  /** Account that opened the rename dialog, for the main-process account boundary. */
  ownerStamp?: import('./dataOwnerPush.js').DataOwnerPushStamp;
  /** `<pluginInstance>:<harnessId>`. */
  key: string;
  /** A display name on this computer; null goes back to the name the plugin declares. */
  name?: string | null;
  hidden?: boolean;
  suspended?: boolean;
  /** Turns these models of the engine off or on again. */
  models?: { ids: string[]; disabled: boolean };
  /** A null effort restores the plugin's default for this model. */
  modelEffort?: { id: string; effort: PluginEngineEffort | null };
}

/** Longest display name the user can give an engine (a plugin's declared name has the same bound). */
export const PLUGIN_ENGINE_NAME_MAX = 64;

/** The engine can run a task of another computer of the same account right now. */
export function isPluginEngineOfferedRemotely(view: Pick<PluginEngineView, 'availability' | 'remoteUse'>): boolean {
  return view.remoteUse?.supported === true && view.remoteUse.enabled === true && view.availability.state !== 'unavailable';
}

/**
 * Engines another computer offers to this one, from its `maker:list-plugin-engines` reply.
 * Entries that are malformed or not opened for remote use are dropped; nothing is filled in.
 */
export function parseOfferedPluginEngines(raw: unknown): PluginEngineView[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): PluginEngineView[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const view = item as Partial<PluginEngineView>;
    const key = typeof view.key === 'string' ? view.key : '';
    if (!key || view.providerId !== pluginEngineProviderId(key) || !pluginEngineKeyFromProviderId(view.providerId)) return [];
    if (typeof view.name !== 'string' || !view.name || !Array.isArray(view.models)) return [];
    const availability = view.availability;
    if (!availability || typeof availability !== 'object' || typeof availability.state !== 'string') return [];
    const remoteUse = view.remoteUse;
    if (!remoteUse || typeof remoteUse !== 'object') return [];
    const models = view.models.filter((model): model is PluginEngineModel =>
      !!model && typeof model === 'object' && typeof model.id === 'string' && !!model.id && typeof model.displayName === 'string')
      .map((model) => ({
        ...model,
        ...(Array.isArray(model.efforts) ? { efforts: model.efforts.filter(isPluginEngineEffort) } : {}),
      }));
    const permissionModes = Array.isArray(view.permissionModes)
      ? view.permissionModes.filter((mode): mode is PluginEnginePermissionMode =>
        !!mode && typeof mode === 'object' && isPluginEnginePermissionModeId(mode.id) && typeof mode.displayName === 'string')
      : [];
    const rawRouting = view.hostModelRouting;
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
    const offered: PluginEngineView = {
      ...(view as PluginEngineView),
      models,
      ...(typeof view.defaultModelAllowed === 'boolean' ? { defaultModelAllowed: view.defaultModelAllowed } : {}),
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
    if (!hostModelRouting) delete offered.hostModelRouting;
    if (view.hostModelRoutingDeclared !== true) delete offered.hostModelRoutingDeclared;
    if (view.standaloneProvider !== true) delete offered.standaloneProvider;
    delete offered.byokModelRelay;
    // The owner's picker and settings choices stay on the owner's computer: an engine that is
    // offered here is listed for this computer's tasks whether or not its owner hid it there.
    delete offered.hidden;
    delete offered.suspended;
    delete offered.declaredName;
    delete offered.disabledModels;
    return isPluginEngineOfferedRemotely(offered) ? [offered] : [];
  });
}

/**
 * 「设置 → 模型供应商」里直接选中某个插件引擎的一次性参数 `pluginEngine=<引擎 key>`。
 * ProvidersSection 等引擎列表到了再消费并从 URL 摘除(与 `receivedShare` 同一做法)。
 */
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

/** `(<ghostId>:<harnessId>, <hostProviderId>)` → `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>`. */
export function pluginEngineHostRoutedProviderId(key: string, hostProviderId: string): string {
  return `${PLUGIN_ENGINE_PROVIDER_PREFIX}${key}@${hostProviderId}`;
}

/**
 * `acp-plugin:<ghostId>:<harnessId>` (or `…~<suffix>` or `…@<hostProviderId>`) →
 * `<ghostId>:<harnessId>` (or `…~<suffix>` for taken-out account providers), else null.
 */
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

export function isPluginEngineKind(kind: unknown): kind is typeof PLUGIN_ENGINE_AGENT_KIND {
  return kind === PLUGIN_ENGINE_AGENT_KIND;
}

/**
 * 任务来源是否允许在已有任务内切到 / 换出插件引擎。
 * 与内置引擎同等开放所有非 review 来源（普通任务、伙伴、IM、官方 hook、侧边追问、定时任务、learn 等）；
 * review 任务路由固定跟随源任务，保持关闭。
 */
export function isPluginEngineSwitchSourceAllowed(source: string | null | undefined): boolean {
  return source !== 'review';
}

export function isPluginEngineSelectable(
  engine: Pick<PluginEngineView, 'availability' | 'suspended'>,
): boolean {
  // 'unknown' = the plugin never published a status: allowed, the entry process reports failures.
  return engine.availability.state !== 'unavailable' && engine.suspended !== true;
}

function hasHostModelRouting(engine: Pick<PluginEngineView, 'hostModelRouting'>): boolean {
  return Boolean(engine.hostModelRouting?.protocols.length);
}

const BYOK_HOST_PROVIDER_CATEGORY = 'byok';

type HostModelProviderIdentity = { auth?: { native?: string | null } };

/** Prefer the catalog's account identity over the legacy ID heuristic. */
export function isHostModelXaiSubscription(providerId: string, provider?: HostModelProviderIdentity | null): boolean {
  return provider ? provider.auth?.native === 'xai' : hasXaiHostProviderId(providerId);
}

function hasXaiHostProviderId(id: string): boolean {
  return id === 'xai' || id.startsWith('xai-') || id.startsWith('xai~');
}

/** Category matches never replace a caller's catalog, protocol or authorization checks. */
export function matchesHostModelProviderAllowlist(
  providers: readonly string[] | undefined,
  providerId: string,
  categories: { enterpriseByok?: boolean; xai?: () => boolean },
): boolean {
  return !providers?.length || providers.some(slug =>
    slug === BYOK_HOST_PROVIDER_CATEGORY ? categories.enterpriseByok === true
      : slug === providerId || (slug === 'xai' && categories.xai?.() === true));
}

/**
 * Whether the engine declares the routing capability for this provider ID.
 * The catalog and Main still validate provider provenance, the model and access.
 */
export function supportsPluginEngineHostProvider(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay'>,
  hostProviderId: string,
  isXaiSubscription: (id: string) => boolean = hasXaiHostProviderId,
): boolean {
  const routing = engine.hostModelRouting;
  if (hostProviderId.startsWith('byok-')) {
    return engine.byokModelRelay === true && routing?.protocols.includes('anthropic-messages') === true
      && matchesHostModelProviderAllowlist(routing.providers, hostProviderId, { enterpriseByok: true });
  }
  // Existing ordinary pairings are still checked by the resolver. A list
  // using the new category must also pass earlier admission/selection.
  return !!routing?.protocols.length && (!routing.providers?.includes(BYOK_HOST_PROVIDER_CATEGORY)
    || matchesHostModelProviderAllowlist(routing.providers, hostProviderId, { xai: () => isXaiSubscription(hostProviderId) }));
}

/**
 * True when a plugin harness only pairs with Cindy's own model providers (no standalone model
 * catalog or provider-managed accounts). Pure harnesses stay out of Settings → Model Providers and
 * out of the model selector's standalone provider rail, while preserving engines like Antigravity
 * (Google Gemini accounts) and DeepSeek Harness.
 */
export function isPureHostRoutedPluginEngine(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'hostModelRoutingDeclared' | 'accounts' | 'standaloneProvider'> & {
    models: readonly unknown[];
    disabledModels?: readonly unknown[];
  },
): boolean {
  if (engine.accounts || engine.standaloneProvider) return false;
  if (engine.models.length > 0 || (engine.disabledModels?.length ?? 0) > 0) return false;
  return Boolean(engine.hostModelRouting?.protocols.length || engine.hostModelRoutingDeclared);
}

/** Only BYOK relay is available: there is no engine-owned fallback model to offer. */
export function isByokRelayOnlyPluginEngine(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'models' | 'byokModelRelay' | 'hostModelRoutingDeclared' | 'accounts' | 'standaloneProvider' | 'disabledModels'>,
): boolean {
  const protocols = engine.hostModelRouting?.protocols;
  return engine.byokModelRelay === true && isPureHostRoutedPluginEngine(engine)
    && Boolean(protocols?.length && protocols.every(protocol => protocol === 'anthropic-messages'));
}

/**
 * Whether Cindy's host model proxy (`resolveHostModelProxyRoute`) currently supports routing
 * this provider to a host-routed plugin harness:
 * - xAI / SuperGrok subscription accounts (`xai`, `xai-*`, `xai~*`, or `auth.native === 'xai'`)
 * - User-configured BYOM custom providers (`source === 'user'`)
 * Built-in providers whose auth/endpoints are not wired into the proxy (`openai`, `xd`,
 * `anthropic`, etc.) return false so the picker and tools never offer a route that would fail at launch.
 */
export function isSupportedHostModelProxyProvider(
  providerId: string,
  provider?: { source?: string; auth?: { native?: string | null } } | null,
): boolean {
  if (provider) {
    if (provider.auth?.native === 'xai') return true;
    // Standalone ChatGPT/Codex or Claude subscription accounts are projected as `source: 'user'`
    // with `auth.native` set; only BYOM custom providers without non-xAI native auth are supported.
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
  'key' | 'availability' | 'suspended' | 'hidden' | 'accountProviderOf' | 'hostModelRouting' | 'byokModelRelay'
> & { deviceId?: string | null };

/**
 * Returns host-routed plugin harnesses that can execute a Cindy model row (`entry`) on `deviceId`.
 * Matches by host proxy support, device scope, optional provider allowlist, and advertised wire protocol.
 */
export function matchingHostRoutedPluginHarnesses<T extends HostRoutedPluginEngineCandidate>(
  engines: readonly T[],
  entry: {
    providerId: string;
    capabilities: Partial<Record<string, { outboundApi?: string | null; nativeApi?: string | null }>>;
  },
  deviceId?: string | null,
  provider?: { source?: string; auth?: { native?: string | null } } | null,
): T[] {
  // Host-routed harnesses are local-only (not offered for remote/borrowed computer model rows).
  if (deviceId != null) return [];
  const isByok = entry.providerId.startsWith('byok-');
  if (isByok ? provider?.source !== 'organization' : !isSupportedHostModelProxyProvider(entry.providerId, provider)) return [];
  const entryProtocols = new Set<string>();
  // Only match against protocols the provider endpoint actually serves (`outboundApi`), never the
  // model vendor's `nativeApi` (which may differ when a custom provider serves a model via compat).
  for (const cap of Object.values(entry.capabilities)) {
    for (const protocol of outboundApiProtocols(cap?.outboundApi)) {
      entryProtocols.add(protocol);
    }
  }
  if (entryProtocols.size === 0) return [];
  const isXaiSubscription = () => isHostModelXaiSubscription(entry.providerId, provider);
  return engines.filter((engine) => {
    if (engine.deviceId) return false;
    if (engine.accountProviderOf || engine.key.includes('~')) return false;
    if (!isPluginEngineSelectable(engine) || engine.hidden === true) return false;
    if (isByok) return entry.capabilities['claude-code']?.outboundApi === 'anthropic-messages'
      && supportsPluginEngineHostProvider(engine, entry.providerId);
    const routing = engine.hostModelRouting;
    if (!routing || !matchesHostModelProviderAllowlist(routing.providers, entry.providerId, { xai: isXaiSubscription })) return false;
    return routing.protocols.some((protocol) => entryProtocols.has(protocol));
  });
}

function pickHostRoutedPluginHarnessCapability<
  TCap extends { outboundApi?: string | null; wireModelId?: string | null },
>(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay'>,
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
  const supportedSet = new Set<string>(supported);
  const matches = (cap: TCap | undefined): boolean =>
    Boolean(cap && outboundApiProtocols(cap.outboundApi).some((protocol) => supportedSet.has(protocol)));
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

/**
 * Resolves the wire model id for a matched host-routed plugin harness from the row's
 * protocol-compatible capabilities (preferring `preferredAgent` when its `outboundApi` is
 * already compatible, then following `codex → pi → claude-code` runtime order).
 */
export function resolveHostRoutedPluginHarnessModelId(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay'>,
  entry: {
    providerId?: string;
    modelId: string;
    capabilities: Partial<Record<string, { outboundApi?: string | null; wireModelId?: string | null }>>;
  },
  preferredAgent?: string | null,
  fallbackModelId?: string | null,
): string {
  const matched = pickHostRoutedPluginHarnessCapability(engine, entry, preferredAgent);
  if (matched) {
    if (preferredAgent && matched === entry.capabilities[preferredAgent]) {
      return matched.wireModelId ?? fallbackModelId ?? entry.modelId;
    }
    return matched.wireModelId ?? entry.modelId;
  }
  return fallbackModelId ?? entry.modelId;
}

/**
 * Enumerates every wire model id that the unified model panel can save for a matched host-routed
 * plugin harness row (recommended capability first, followed by any other visible, protocol-compatible
 * capability on the same row that resolves to a distinct wire model id, e.g. `xai/grok-4.7` vs `grok-4.7`).
 */
export function resolveHostRoutedPluginHarnessModelIds(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay'>,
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

/**
 * Resolves the selectable plugin-engine efforts and default effort for a matched host-routed
 * plugin harness row, matching the same protocol-compatible capability order as model resolution.
 */
export function resolveHostRoutedPluginHarnessEfforts(
  engine: Pick<PluginEngineView, 'hostModelRouting' | 'byokModelRelay'>,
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
  const supportedSet = new Set<string>(supported);
  const effortSet = new Set<PluginEngineEffort>();
  for (const cap of Object.values(entry.capabilities)) {
    if (!cap || !outboundApiProtocols(cap.outboundApi).some((protocol) => supportedSet.has(protocol))) continue;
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
