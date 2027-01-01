import { isSafeGhostRelativePath } from './internal/ghostPath.js';
import { GHOST_TOOLS_MAX } from './internal/toolsLimit.js';
import { validateWithStoredMcpApps, ghostMcpAppsValidationError, parseGhostMcpApps, type GhostMcpApps } from './toolUi.js';
import { parseGhostSecretCheck, type GhostSecretCheckDecl } from './secretCheck.js';
import { parseGhostRoutineEvents, type GhostRoutineEvents } from './routineEvents.js';
import { parseGhostModelsNeeds, type GhostModelsNeeds } from './pluginModels.js';
import { parseGhostHarnesses, type GhostHarnessDecl } from './pluginHarnesses.js';
import { parseGhostFileOpener, type GhostFileOpenerDecl } from './pluginFileOpener.js';
import { parseGhostSystemPromptFragments, type GhostSystemPromptFragment } from './runtimeContext.js';
import { GHOST_LOCALES, type GhostLocale } from './locales.js';
import { validateGhostReadmeDeclaration } from './readme.js';
import { GHOST_COMPOSER_STATE_TOPIC } from './composerState.js';
export { GHOST_LOCALES, type GhostLocale } from './locales.js';

export const GHOST_MANIFEST_FILE = 'ghost.json';

export const CINDY_FILE_EXT = '.cindy';

export const GHOST_MANIFEST_SCHEMA_VERSION = 3 as const;

export const GHOST_MANIFEST_SUMMARY_MAX_CHARS = 300;

export { GHOST_TOOLS_MAX };

export type GhostManifestLocales = {
  en: string;
} & Partial<Record<Exclude<GhostLocale, 'en'>, string>>;

export const GHOST_LOCALE_MAX_BYTES = 64 * 1024;

const GHOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME_RE.test(name);
}

export const LEGACY_GHOST_SLOTS = [
  'subscribe',
  'tool',
  'card',
  'panel',
  'main-view',
  'task-view',
  'cindy',
  'agent',
  'node',
  'network',
  'notify',
  'badge',
  'confirm',
  'form',
  'fs',
  'library',
  'device-sync',
  'session-context',
  'pick',
  'preview',
  'skill',
  'workspace',
  'ios-simulator',
  'live-screen',
] as const;
type LegacyGhostSlot = string;

const GHOST_SLOT_NAME_RE = /^[a-z][a-z0-9._:-]{0,127}$/;

export const GHOST_LAUNCH_MODES = ['on-demand', 'resident'] as const;
export type GhostLaunchMode = (typeof GHOST_LAUNCH_MODES)[number];

export const GHOST_PANEL_POSITIONS = ['left', 'right', 'top', 'bottom', 'tab'] as const;
export type GhostPanelPosition = (typeof GHOST_PANEL_POSITIONS)[number];

export interface GhostPanelDecl {
  title?: string;
  position?: GhostPanelPosition;
  html: string;
  minWidth?: number;
  defaultFraction?: number;
}

export const GHOST_MAIN_VIEW_ICONS = [
  'puzzle',
  'globe',
  'code',
  'folder',
  'database',
  'chart-column',
  'image',
  'message-circle',
  'calendar-days',
] as const;
export type GhostMainViewIcon = (typeof GHOST_MAIN_VIEW_ICONS)[number];

export const GHOST_MAIN_VIEW_OPEN_MODES = ['page', 'sidebar', 'window'] as const;
export type GhostMainViewOpenMode = (typeof GHOST_MAIN_VIEW_OPEN_MODES)[number];
export const GHOST_TAB_SIDES = ['left', 'right', 'top', 'bottom'] as const;
export type GhostTabSide = (typeof GHOST_TAB_SIDES)[number];

export interface GhostMainViewDecl {
  title?: string;
  icon?: GhostMainViewIcon;
  preferredIcon?: string;
  navIcon?: string;
  html: string;
  open?: GhostMainViewOpenMode;
  side?: GhostTabSide;
  multiple?: true;
}

export interface GhostTaskViewDecl {
  title?: string;
  html: string;
  remote?: true;
}

export interface GhostToolDecl {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  exposure?: 'startup';
  approval?: 'auto' | 'each-call';
}

export interface GhostAgentSetting {
  key: string;
  scope: 'device' | 'account';
  readTool: string;
  updateTool?: string;
}

export function parseGhostAgentSettings(value: unknown, tools: readonly GhostToolDecl[] | undefined): GhostAgentSetting[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return undefined;
  const names = new Set(tools?.map(tool => tool.name));
  const settings = new Map<string, GhostAgentSetting>();
  for (const item of value) {
    if (!isPlainObject(item) || typeof item.key !== 'string' ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(item.key) || settings.has(item.key) ||
        (item.scope !== 'device' && item.scope !== 'account') ||
        typeof item.readTool !== 'string' || !names.has(item.readTool) ||
        (item.updateTool !== undefined && (typeof item.updateTool !== 'string' ||
          item.updateTool === item.readTool || !names.has(item.updateTool)))) return undefined;
    settings.set(item.key, {
      key: item.key, scope: item.scope, readTool: item.readTool,
      ...(typeof item.updateTool === 'string' ? { updateTool: item.updateTool } : {}),
    });
  }
  const readers = new Set([...settings.values()].map(item => item.readTool));
  return [...settings.values()].some(item => item.updateTool && readers.has(item.updateTool))
    ? undefined
    : [...settings.values()];
}

export interface GhostCardNeeds {
  externalLinks?: boolean;
}

export const GHOST_HOST_TOOL_GROUPS = ['history', 'control', 'handoff', 'settings', 'scheduler', 'terminal', 'files', 'storage', 'browser', 'computer', 'ssh', 'docs', 'discovery', 'usage', 'github'] as const;
export type GhostHostToolGroup = (typeof GHOST_HOST_TOOL_GROUPS)[number];

export function declaredGhostHostToolGroups(manifest: { agent?: { hostTools?: unknown } }): GhostHostToolGroup[] {
  const groups = manifest.agent?.hostTools;
  return Array.isArray(groups) ? GHOST_HOST_TOOL_GROUPS.filter(group => groups.includes(group)) : [];
}

export interface GhostAgentNeeds {
  hostTools?: string[];
  background?: boolean;
  errand?: boolean;
  tasks?: boolean;
  targets?: boolean;
  delegation?: boolean;
  hiddenTasks?: boolean;
  schedule?: boolean;
  observe?: boolean;
  companions?: boolean;
  modelPreferences?: boolean;
  checks?: boolean;
  checkSources?: string[];
}

export const GHOST_NODE_PROTOCOLS = ['json-rpc-stdio', 'mcp-stdio'] as const;
export type GhostNodeProtocol = (typeof GHOST_NODE_PROTOCOLS)[number];

export const GHOST_NODE_LIFECYCLES = ['on-demand', 'resident'] as const;
export type GhostNodeLifecycle = (typeof GHOST_NODE_LIFECYCLES)[number];

export const GHOST_NODE_MAX_SECRET_BINDINGS = 4;
export const GHOST_NODE_MAX_SECRET_METHODS = 16;
const GHOST_NODE_MCP_RESERVED_METHODS = new Set(['initialize', 'notifications/initialized']);

export function isGhostNodeMcpReservedMethod(method: string): boolean {
  return GHOST_NODE_MCP_RESERVED_METHODS.has(method);
}

export interface GhostNodeSecretBinding {
  oauthSecret?: string;
  key: string;
  label: string;
  methods: string[];
  entry?: string;
  hint?: string;
  url?: string;
}

export interface GhostNodeNeeds {
  entry: string;
  protocol: GhostNodeProtocol;
  lifecycle?: GhostNodeLifecycle;
  idleTimeoutSeconds?: number;
  entries?: string[];
  childSpawn?: boolean;
  inheritEnv?: boolean;
  secretBindings?: GhostNodeSecretBinding[];
}

export const GHOST_NODE_MAX_EXTRA_ENTRIES = 4;

export const GHOST_MODEL_IMAGE_ACTIONS = ['generate', 'edit'] as const;
export type GhostModelImageAction = (typeof GHOST_MODEL_IMAGE_ACTIONS)[number];

export const GHOST_MODEL_VIDEO_ACTIONS = ['generate', 'edit'] as const;
export type GhostModelVideoAction = (typeof GHOST_MODEL_VIDEO_ACTIONS)[number];

export const GHOST_CINDY_MEDIA_ACTIONS = ['deposit'] as const;
export type GhostCindyMediaAction = (typeof GHOST_CINDY_MEDIA_ACTIONS)[number];

export const GHOST_CINDY_TEXT_ACTIONS = ['oneshot'] as const;
export type GhostCindyTextAction = (typeof GHOST_CINDY_TEXT_ACTIONS)[number];

export const GHOST_CINDY_MODELS_ACTIONS = ['decisions', 'rerank', 'media_request'] as const;
export type GhostCindyModelsAction = (typeof GHOST_CINDY_MODELS_ACTIONS)[number];

export function isGhostCindyModelActionsDeclaration(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every(action => typeof action === 'string' && GHOST_SLOT_NAME_RE.test(action)) &&
    new Set(value).size === value.length;
}

export const GHOST_CINDY_EMBED_ACTIONS = ['text'] as const;
export type GhostCindyEmbedAction = (typeof GHOST_CINDY_EMBED_ACTIONS)[number];

export const GHOST_CINDY_SEARCH_ACTIONS = ['web'] as const;
export type GhostCindySearchAction = (typeof GHOST_CINDY_SEARCH_ACTIONS)[number];

export interface GhostCindyNeeds {
  image?: GhostModelImageAction[];
  video?: GhostModelVideoAction[];
  media?: GhostCindyMediaAction[];
  text?: GhostCindyTextAction[];
  embed?: GhostCindyEmbedAction[];
  models?: GhostCindyModelsAction[];
  search?: GhostCindySearchAction[];
  oneshotModel?: string;
}

export const GHOST_SUBSCRIBE_TOPICS = ['turn', 'session', 'activity', 'message', 'task-state', 'tool-execution', 'native-recovery', GHOST_COMPOSER_STATE_TOPIC] as const;
export type GhostSubscribeTopic = (typeof GHOST_SUBSCRIBE_TOPICS)[number];

export const GHOST_SUBSCRIBE_HOOKS = ['will-user-message', 'will-assistant-message'] as const;
export type GhostSubscribeHook = (typeof GHOST_SUBSCRIBE_HOOKS)[number] | 'will-start-turn' | 'will-model-request' | 'will-compose-context' | 'will-search-memory' | 'will-tool-call' | 'did-tool-result';

export interface GhostSubscribeResultFilter {
  minChars?: number;
  maxChars?: number;
}

export interface GhostSubscribeNeeds {
  topics?: GhostSubscribeTopic[];
  hooks?: GhostSubscribeHook[];
  defaultOn?: true;
  resultFilter?: GhostSubscribeResultFilter;
}

export const GHOST_RUNTIME_DEFAULT_ON_HOOKS: readonly GhostSubscribeHook[] = ['will-model-request', 'did-tool-result'];

export function parseGhostSubscribeResultFilter(value: unknown): GhostSubscribeResultFilter | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'minChars' && key !== 'maxChars') return null;
  }
  const { minChars, maxChars } = value;
  if (minChars === undefined && maxChars === undefined) return null;
  if (minChars !== undefined && (typeof minChars !== 'number' || !Number.isSafeInteger(minChars) || minChars < 0)) return null;
  if (maxChars !== undefined && (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 0)) return null;
  if (minChars !== undefined && maxChars !== undefined && minChars > maxChars) return null;
  return {
    ...(minChars !== undefined ? { minChars } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
  };
}

export function mergeGhostSubscribeResultFilters(
  filters: readonly (GhostSubscribeResultFilter | undefined)[],
): GhostSubscribeResultFilter | undefined {
  if (!filters.length) return undefined;
  let minChars: number | undefined;
  let maxChars: number | undefined;
  let hasMin = true;
  let hasMax = true;
  for (const filter of filters) {
    if (!filter) return undefined;
    if (filter.minChars === undefined) hasMin = false;
    else minChars = minChars === undefined ? filter.minChars : Math.min(minChars, filter.minChars);
    if (filter.maxChars === undefined) hasMax = false;
    else maxChars = maxChars === undefined ? filter.maxChars : Math.max(maxChars, filter.maxChars);
  }
  const merged: GhostSubscribeResultFilter = {
    ...(hasMin && minChars !== undefined ? { minChars } : {}),
    ...(hasMax && maxChars !== undefined ? { maxChars } : {}),
  };
  return merged.minChars !== undefined || merged.maxChars !== undefined ? merged : undefined;
}

export const GHOST_NETWORK_MAX_HOSTS = 8;
export const GHOST_NETWORK_MAX_SECRETS = 6;
export const GHOST_NETWORK_MAX_CONNECTION_DECLS = 2;
export const GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL = 8;

const GHOST_NETWORK_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export function isValidGhostNetworkHostPattern(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 253) return false;
  if (p.includes('://')) {
    try {
      const url = new URL(p);
      return ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && url.origin === p
        && !url.hostname.includes('*') && !url.username && !url.password;
    } catch { return false; }
  }
  const bare = p.startsWith('*.') ? p.slice(2) : p;
  const labels = bare.split('.');
  if (labels.length < 2) return false;
  if (labels.every((l) => /^\d+$/.test(l))) return false;
  return labels.every((l) => GHOST_NETWORK_LABEL_RE.test(l));
}

export function ghostNetworkTargetMatches(pattern: string, url: URL): boolean {
  return pattern.includes('://') ? pattern === url.origin
    : url.protocol === 'https:' && url.port === '' && ghostNetworkHostMatches(pattern, url.hostname);
}

function ghostNetworkHostMatches(pattern: string, hostname: string): boolean {
  if (pattern.startsWith('*.'))
    return hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1;
  return hostname === pattern;
}

export interface GhostSecretInjectDecl {
  hosts?: string[];
  header: string;
  format: string;
}

export const GHOST_SECRET_INJECT_MAX = 4;

export function ghostSecretInjections<T extends GhostSecretInjectDecl>(inject: T | readonly T[]): readonly T[] {
  return Array.isArray(inject) ? (inject as readonly T[]) : [inject as T];
}

export function ghostSecretInjectionScope(inject: GhostSecretInjectDecl, networkHosts: readonly string[]): readonly string[] {
  return inject.hosts ?? networkHosts.filter((pattern) => !pattern.includes('://'));
}

export function ghostSecretInjectHosts(
  inject: GhostSecretInjectDecl | readonly GhostSecretInjectDecl[],
  networkHosts: readonly string[],
): string[] {
  return [...new Set(ghostSecretInjections(inject).flatMap((item) => ghostSecretInjectionScope(item, networkHosts)))];
}

export function ghostSecretExplicitInjectHosts(inject: GhostSecretInjectDecl | readonly GhostSecretInjectDecl[]): string[] {
  return [...new Set(ghostSecretInjections(inject).flatMap((item) => item.hosts ?? []))];
}

export type GhostSecretInjectParseResult =
  | { ok: true; inject: GhostSecretInjectDecl | GhostSecretInjectDecl[]; injections: readonly GhostSecretInjectDecl[] }
  | { ok: false; reason: string };

function parseGhostSecretInjectItem(
  raw: unknown,
  key: string,
  hosts: readonly string[],
): { ok: true; inject: GhostSecretInjectDecl } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: `network.secrets[${JSON.stringify(key)}].inject 必填(凭证要声明注入到哪个请求头)` };
  }
  const inj = raw;
  if (typeof inj.header !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(inj.header)) {
    return { ok: false, reason: 'network.secrets[].inject.header 必须是 1–64 位字母/数字/连字符的头名' };
  }
  if (GHOST_NETWORK_FORBIDDEN_INJECT_HEADERS.includes(inj.header.toLowerCase())) {
    return { ok: false, reason: `network.secrets[].inject.header 不允许使用协议关键头 ${JSON.stringify(inj.header)}` };
  }
  if (
    typeof inj.format !== 'string' ||
    inj.format.length === 0 ||
    inj.format.length > 200 ||
    inj.format.split('{value}').length !== 2
  ) {
    return {
      ok: false,
      reason: 'network.secrets[].inject.format 必须是 ≤200 字符且恰含一个 {value} 占位的字符串(如 "Bearer {value}")',
    };
  }
  let injectHosts: string[] | undefined;
  if (inj.hosts !== undefined) {
    if (!Array.isArray(inj.hosts) || inj.hosts.length === 0) {
      return { ok: false, reason: 'network.secrets[].inject.hosts 必须是非空数组(或省略 = 全部白名单域名)' };
    }
    injectHosts = [];
    for (const ih of inj.hosts) {
      if (typeof ih !== 'string' || !hosts.includes(ih.trim().toLowerCase())) {
        return {
          ok: false,
          reason: `network.secrets[].inject.hosts 含 ${JSON.stringify(ih)}——必须逐字取自 network.hosts 声明条目`,
        };
      }
      const ihNorm = ih.trim().toLowerCase();
      if (injectHosts.includes(ihNorm)) {
        return { ok: false, reason: `network.secrets[].inject.hosts 含重复条目 ${JSON.stringify(ih)}` };
      }
      injectHosts.push(ihNorm);
    }
  }
  return {
    ok: true,
    inject: { header: inj.header, format: inj.format, ...(injectHosts !== undefined ? { hosts: injectHosts } : {}) },
  };
}

export function parseGhostSecretInject(
  raw: unknown,
  key: string,
  hosts: readonly string[],
  source: string | undefined,
): GhostSecretInjectParseResult {
  const list = Array.isArray(raw);
  if (list && (raw.length === 0 || raw.length > GHOST_SECRET_INJECT_MAX)) {
    return {
      ok: false,
      reason: `network.secrets[${JSON.stringify(key)}].inject 写成数组时必须是 1–${GHOST_SECRET_INJECT_MAX} 项`,
    };
  }
  if (list && (source === 'oidc-token' || source === 'gh-cli')) {
    return { ok: false, reason: `network.secrets[].source 为 ${source} 时 inject 只能写单个对象` };
  }
  const injections: GhostSecretInjectDecl[] = [];
  const seenHeaders = new Set<string>();
  for (const item of list ? (raw as unknown[]) : [raw]) {
    const parsed = parseGhostSecretInjectItem(item, key, hosts);
    if (!parsed.ok) return parsed;
    const lower = parsed.inject.header.toLowerCase();
    if (seenHeaders.has(lower)) {
      return {
        ok: false,
        reason: `network.secrets[${JSON.stringify(key)}].inject 含重复请求头 ${JSON.stringify(parsed.inject.header)}`,
      };
    }
    seenHeaders.add(lower);
    injections.push(parsed.inject);
  }
  const first = injections[0]!;
  if (source === 'oidc-token') {
    if (first.header !== 'Authorization' || first.format !== 'Bearer {value}') {
      return { ok: false, reason: 'network.secrets[].source 为 oidc-token 时 inject 必须是 Authorization: Bearer {value}' };
    }
    if (first.hosts === undefined || first.hosts.length === 0) {
      return { ok: false, reason: 'network.secrets[].source 为 oidc-token 时必须显式声明非空 inject.hosts' };
    }
    if (first.hosts.some((host) => host.startsWith('*.') || host.includes('://'))) {
      return { ok: false, reason: 'network.secrets[].source 为 oidc-token 时 inject.hosts 只允许精确域名,不允许通配' };
    }
  }
  if (source === 'gh-cli') {
    if (first.header !== 'Authorization' || first.format !== 'Bearer {value}') {
      return { ok: false, reason: 'network.secrets[].source 为 gh-cli 时 inject 必须是 Authorization: Bearer {value}' };
    }
    if (first.hosts === undefined || first.hosts.length !== 1 || first.hosts[0] !== 'api.github.com') {
      return { ok: false, reason: 'network.secrets[].source 为 gh-cli 时 inject.hosts 必须且只能是 api.github.com' };
    }
  }
  return { ok: true, inject: list ? injections : first, injections };
}

export const GHOST_SECRET_EXCHANGE_CONTENT_TYPES = [
  'application/json',
  'application/x-www-form-urlencoded',
] as const;
export type GhostSecretExchangeContentType = (typeof GHOST_SECRET_EXCHANGE_CONTENT_TYPES)[number];

export const GHOST_SECRET_EXCHANGE_BODY_MAX_CHARS = 2048;
export const GHOST_SECRET_EXCHANGE_TTL_DEFAULT_S = 3600;
export const GHOST_SECRET_EXCHANGE_TTL_MIN_S = 60;
export const GHOST_SECRET_EXCHANGE_TTL_MAX_S = 30 * 24 * 3600;
export const GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

export const GHOST_OAUTH_IDENTITY_TEMPLATE_PLACEHOLDER_RE = /\{([^{}]*)\}/g;
export const GHOST_OAUTH_IDENTITY_TEMPLATE_MAX_CHARS = 200;

export interface GhostSecretExchangeDecl {
  url: string;
  bodyFormat: string;
  contentType?: GhostSecretExchangeContentType;
  tokenPath: string;
  ttlSeconds?: number;
}

export const GHOST_OAUTH_SCOPES_MAX = 256;
export const GHOST_OAUTH_CLIENT_ID_ALTERNATIVES_MAX = 8;
export const GHOST_OAUTH_EXTRA_PARAMS_MAX = 8;
export const GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS: readonly string[] = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'scope',
  'code_challenge',
  'code_challenge_method',
];

export const GHOST_OAUTH_SCOPE_PARAMS = ['scope', 'user_scope'] as const;
export type GhostOauthScopeParam = (typeof GHOST_OAUTH_SCOPE_PARAMS)[number];

export interface GhostSecretOauthDecl {
  authorizeUrl: string;
  tokenUrl: string;
  deviceAuthorizationUrl?: string;
  clientId?: string;
  clientIdAlternatives?: string[];
  clientSecret?: string;
  scopes?: string[];
  scopeDelimiter?: ',';
  scopeParam?: GhostOauthScopeParam;
  pkce?: boolean;
  extraAuthorizeParams?: Record<string, string>;
  identity?: {
    url: string;
    labelPath: string;
    displayTemplate?: string;
    avatarPath?: string;
  };
  redirectPort?: number;
  tokenBroker?: string;
  brokerBounce?: { path: string; callbackPath: string };
}

export const GHOST_OAUTH_TOKEN_BROKER_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export const GHOST_OAUTH_BOUNCE_PATH_RE = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

export const GHOST_SECRET_SOURCES = [
  'user',
  'login-email',
  'oauth',
  'login-feishu-token',
  'oidc-token',
  'gh-cli',
] as const;
export type GhostSecretSource = (typeof GHOST_SECRET_SOURCES)[number];

export interface GhostSecretDecl {
  key: string;
  label: string;
  source?: GhostSecretSource;
  hint?: string;
  url?: string;
  inject: GhostSecretInjectDecl | GhostSecretInjectDecl[];
  exchange?: GhostSecretExchangeDecl;
  check?: GhostSecretCheckDecl;
  oauth?: GhostSecretOauthDecl;
  input?: 'ghost';
}

export const GHOST_CONNECTION_SOURCES = ['user', 'glab-cli'] as const;
export type GhostConnectionSource = (typeof GHOST_CONNECTION_SOURCES)[number];

export interface GhostConnectionDecl {
  key: string;
  label: string;
  source?: GhostConnectionSource;
  hint?: string;
  inject: { header: string; format: string };
  maxConnections?: number;
}

export interface GhostNetworkNeeds {
  hosts: string[];
  secrets?: GhostSecretDecl[];
  connections?: GhostConnectionDecl[];
}

export const GHOST_NETWORK_FORBIDDEN_INJECT_HEADERS: readonly string[] = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'cookie',
  'origin',
  'referer',
  'content-type',
];

export const GHOST_PREVIEW_MAX_HOSTS = 4;

export interface GhostPreviewNeeds {
  hosts: string[];
}

export const GHOST_PREVIEW_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

export const GHOST_SKILL_MAX_ITEMS = 4;
export const GHOST_SKILL_MD_MAX_BYTES = 64 * 1024;
export const GHOST_SKILL_NAME_MAX_CHARS = 64;
export const GHOST_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const GHOST_MANUAL_MAX_ITEMS = 8;
export const GHOST_MANUAL_ENTRY_FILE = 'MANUAL.md';
export const GHOST_MANUAL_MD_MAX_BYTES = 64 * 1024;
export const GHOST_MANUAL_DESCRIPTION_MAX_CHARS = GHOST_MANIFEST_SUMMARY_MAX_CHARS;

export interface GhostSkillItem {
  dir: string;
  name: string;
  description: string;
}

export interface GhostSkillNeeds {
  items: GhostSkillItem[];
}

export interface GhostManualItem {
  dir: string;
  name: string;
  description: string;
}

export interface GhostManualNeeds {
  items: GhostManualItem[];
}

export type GhostSetupRequirement =
  | { kind: 'secret'; key: string }
  | { kind: 'connection'; key: string }
  | { kind: 'kv'; key: string; label: string };

export interface GhostSetupGroup {
  anyOf: GhostSetupRequirement[];
}

export interface GhostSetupDecl {
  requires: GhostSetupGroup[];
}

export const GHOST_SETUP_MAX_GROUPS = 8;
export const GHOST_SETUP_MAX_ITEMS_PER_GROUP = 8;
export const GHOST_SETUP_KV_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface GhostManifest {
  systemPrompt?: GhostSystemPromptFragment[];
  mcpApps?: unknown;
  mail?: true;
  mailReader?: { tool: string; hosts: string[]; markRead?: true };
  recommendations?: unknown;
  schemaVersion: 2 | typeof GHOST_MANIFEST_SCHEMA_VERSION;
  id: string;
  name: string;
  version: string;
  releaseNotes?: string;
  minCindyVersion?: string;
  author?: string;
  locales?: GhostManifestLocales;
  description?: string;
  whenToUse?: string;
  readme?: GhostManifestLocales;
  icon?: string;
  kind: 'chip';
  entry: string;
  launch?: GhostLaunchMode;
  agent?: GhostAgentNeeds;
  node?: GhostNodeNeeds;
  settingsHtml?: string;
  mobile?: { channels: string[]; panel?: string; mainView?: string; settings?: string };
  settingsHeight?: number;
  showTaskPreferences?: boolean;
  imEntrance?: boolean;
  imEntranceMetadata?: { name: string };
  githubRelease?: unknown;
  slots?: LegacyGhostSlot[];
  card?: GhostCardNeeds;
  tools?: GhostToolDecl[];
  agentSettings?: GhostAgentSetting[];
  cindy?: GhostCindyNeeds;
  subscribe?: GhostSubscribeNeeds;
  routineEvents?: GhostRoutineEvents;
  models?: GhostModelsNeeds;
  harnesses?: GhostHarnessDecl[];
  fileOpener?: GhostFileOpenerDecl;
  network?: GhostNetworkNeeds;
  command?: string;
  keywords?: string[];
  panel?: GhostPanelDecl;
  mainView?: GhostMainViewDecl;
  taskView?: GhostTaskViewDecl;
  preview?: GhostPreviewNeeds;
  skill?: GhostSkillNeeds;
  notify?: true;
  badge?: true;
  confirm?: true;
  form?: true;
  fs?: true;
  library?: true;
  deviceSync?: true;
  sessionContext?: true;
  pick?: true;
  workspace?: true;
  iosSimulator?: true;
  liveScreen?: true;
  manual?: GhostManualNeeds;
  setup?: GhostSetupDecl;
  [key: string]: unknown;
}

export function ghostManifestUsesOidcToken(manifest: GhostManifest): boolean {
  return manifest.network?.secrets?.some((secret) => secret.source === 'oidc-token') ?? false;
}

export function isValidGhostId(id: unknown): id is string {
  return typeof id === 'string' && GHOST_ID_RE.test(id) && !isWindowsReservedName(id);
}

const GHOST_ICON_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function ghostIconMimeType(p: string): string | null {
  const dot = p.lastIndexOf('.');
  if (dot < 0) return null;
  return GHOST_ICON_MIME_BY_EXT[p.slice(dot).toLowerCase()] ?? null;
}

export { isSafeGhostRelativePath } from './internal/ghostPath.js';

export function isGhostNavIconPath(value: unknown): value is string {
  return isSafeGhostRelativePath(value) && /\.svg$/i.test(value);
}

export function hasInvalidGhostNavIcon(raw: unknown): boolean {
  return isPlainObject(raw) && isPlainObject(raw.mainView) && 'navIcon' in raw.mainView && !isGhostNavIconPath(raw.mainView.navIcon);
}

export type ManifestValidation =
  { ok: true; manifest: GhostManifest & { mcpApps?: GhostMcpApps } } | { ok: false; reason: string };

interface ParsedCindyVersion {
  core: readonly [string, string, string];
  prerelease: readonly { numeric: boolean; value: string }[];
}

function compareNumericIdentifiers(left: string, right: string): -1 | 0 | 1 {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function parseCindyVersion(value: string): ParsedCindyVersion | null {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      value,
    );
  if (!match) return null;
  const core = [match[1], match[2], match[3]] as [string, string, string];
  const prerelease: Array<{ numeric: boolean; value: string }> = [];
  for (const part of match[4]?.split('.') ?? []) {
    const numeric = /^\d+$/.test(part);
    if (numeric && !/^(0|[1-9]\d*)$/.test(part)) return null;
    prerelease.push({ numeric, value: part });
  }
  return { core, prerelease };
}

export function isValidCindyVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && parseCindyVersion(value) !== null;
}

export function isVersionlessCindyVersion(value: string): boolean {
  return value === '0.0.0' || value.startsWith('0.0.0-');
}

export function compareCindyVersions(leftValue: string, rightValue: string): -1 | 0 | 1 | null {
  const left = parseCindyVersion(leftValue);
  const right = parseCindyVersion(rightValue);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    const coreComparison = compareNumericIdentifiers(left.core[index], right.core[index]);
    if (coreComparison !== 0) return coreComparison;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    if (left.prerelease.length === right.prerelease.length) return 0;
    return left.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === undefined || rightPart === undefined) {
      return leftPart === undefined ? -1 : 1;
    }
    if (leftPart.numeric !== rightPart.numeric) return leftPart.numeric ? -1 : 1;
    const partComparison = leftPart.numeric
      ? compareNumericIdentifiers(leftPart.value, rightPart.value)
      : leftPart.value === rightPart.value
        ? 0
        : leftPart.value < rightPart.value
          ? -1
          : 1;
    if (partComparison !== 0) return partComparison;
  }
  return 0;
}

export function supportsCindyVersion(
  currentVersion: string,
  minCindyVersion: string | undefined,
): boolean {
  if (minCindyVersion === undefined) return true;
  if (!isValidCindyVersion(currentVersion) || !isValidCindyVersion(minCindyVersion)) return false;
  if (isVersionlessCindyVersion(currentVersion)) return true;
  const comparison = compareCindyVersions(currentVersion, minCindyVersion);
  return comparison !== null && comparison >= 0;
}

function unknownDeclarationFields(raw: Record<string, unknown>, known: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !known.includes(key)));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const GHOST_MANIFEST_RESERVED_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isGhostManifestReservedRecordKey(value: string): boolean {
  return GHOST_MANIFEST_RESERVED_RECORD_KEYS.has(value);
}

const GHOST_MANIFEST_KNOWN_TOP_LEVEL_FIELDS = new Set([
  'mcpApps',
  'routineEvents',
  'models',
  'harnesses',
  'fileOpener',
  'systemPrompt',
  'schemaVersion',
  'id',
  'name',
  'version',
  'releaseNotes',
  'minCindyVersion',
  'author',
  'locales',
  'description',
  'whenToUse',
  'readme',
  'icon',
  'kind',
  'entry',
  'launch',
  'agent',
  'node',
  'settingsHtml',
  'settingsHeight',
  'showTaskPreferences',
  'imEntrance',
  'imEntranceMetadata',
  'githubRelease',
  'slots',
  'card',
  'mail',
  'mailReader',
  'tools',
  'cindy',
  'model',
  'subscribe',
  'network',
  'command',
  'keywords',
  'panel',
  'mainView',
  'taskView',
  'preview',
  'skill',
  'manual',
  'setup',
  'notify',
  'badge',
  'confirm',
  'form',
  'fs',
  'library',
  'deviceSync',
  'sessionContext',
  'pick',
  'workspace',
  'iosSimulator',
  'liveScreen',
]);

const V3_BOOLEAN_CAPABILITY_FIELDS = [
  'notify',
  'badge',
  'confirm',
  'form',
  'fs',
  'library',
  'deviceSync',
  'sessionContext',
  'pick',
  'workspace',
  'iosSimulator',
  'liveScreen',
] as const;

const V3_DECLARATION_TO_LEGACY_SLOT = [
  ['tools', 'tool'],
  ['card', 'card'],
  ['panel', 'panel'],
  ['mainView', 'main-view'],
  ['taskView', 'task-view'],
  ['subscribe', 'subscribe'],
  ['skill', 'skill'],
  ['cindy', 'cindy'],
  ['agent', 'agent'],
  ['node', 'node'],
  ['network', 'network'],
  ['preview', 'preview'],
] as const;

const V3_BOOLEAN_TO_LEGACY_SLOT: Record<(typeof V3_BOOLEAN_CAPABILITY_FIELDS)[number], string> = {
  notify: 'notify',
  badge: 'badge',
  confirm: 'confirm',
  form: 'form',
  fs: 'fs',
  library: 'library',
  deviceSync: 'device-sync',
  sessionContext: 'session-context',
  pick: 'pick',
  workspace: 'workspace',
  iosSimulator: 'ios-simulator',
  liveScreen: 'live-screen',
};

export function getGhostGithubReleaseRepository(manifest: { githubRelease?: unknown; settingsHtml?: unknown }): string | undefined {
  const { githubRelease, settingsHtml } = manifest;
  if (typeof settingsHtml !== 'string' || typeof githubRelease !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(githubRelease) ||
      /\/(?:\.|\.\.)$/.test(githubRelease)) return;
  return githubRelease.toLowerCase();
}

type PreparedGhostManifest = {
  raw: Record<string, unknown>;
  schemaVersion: 2 | 3;
  v3BaseCard: boolean;
  v3BaseAgent: boolean;
  unknownV3Fields: Record<string, unknown>;
};

function prepareGhostManifestForValidation(
  value: unknown,
): { ok: true; prepared: PreparedGhostManifest } | { ok: false; reason: string } {
  if (!isPlainObject(value)) return { ok: false, reason: '清单不是对象' };
  if (value.schemaVersion !== 2 && value.schemaVersion !== 3) {
    return {
      ok: false,
      reason: `schemaVersion 必须是 2 或 3,得到 ${JSON.stringify(value.schemaVersion)}(v1 声明型已于 2026-07-12 移除)`,
    };
  }
  if (value.schemaVersion === 2) {
    return {
      ok: true,
      prepared: {
        raw: Array.isArray(value.slots)
          ? { ...value, slots: dropEmptyLegacyCapabilitySlots(value, value.slots) }
          : value,
        schemaVersion: 2,
        v3BaseCard: false,
        v3BaseAgent: false,
        unknownV3Fields: {},
      },
    };
  }
  if (value.slots !== undefined) {
    return { ok: false, reason: 'schemaVersion 3 不再支持 slots；请直接声明对应能力字段' };
  }
  if (value.minCindyVersion === undefined) {
    return { ok: false, reason: 'schemaVersion 3 必须声明 minCindyVersion' };
  }
  for (const field of V3_BOOLEAN_CAPABILITY_FIELDS) {
    if (value[field] !== undefined && value[field] !== true) {
      return { ok: false, reason: `${field} 出现时必须是 true；不需要时请省略` };
    }
  }
  const syntheticSlots: string[] = [];
  for (const [field, slot] of V3_DECLARATION_TO_LEGACY_SLOT) {
    if (value[field] !== undefined) syntheticSlots.push(slot);
  }
  for (const field of V3_BOOLEAN_CAPABILITY_FIELDS) {
    if (value[field] === true) syntheticSlots.push(V3_BOOLEAN_TO_LEGACY_SLOT[field]);
  }
  const v3BaseCard = isPlainObject(value.card) && Object.keys(value.card).length === 0;
  const v3BaseAgent = isPlainObject(value.agent) && Object.keys(value.agent).length === 0;
  return {
    ok: true,
    prepared: {
      raw: {
        ...value,
        slots: syntheticSlots,
        ...(v3BaseCard ? { card: undefined } : {}),
        ...(v3BaseAgent ? { agent: undefined } : {}),
      },
      schemaVersion: 3,
      v3BaseCard,
      v3BaseAgent,
      unknownV3Fields: Object.fromEntries(
        Object.entries(value).filter(
          ([key]) => key === 'model' || !GHOST_MANIFEST_KNOWN_TOP_LEVEL_FIELDS.has(key),
        ),
      ),
    },
  };
}

function dropEmptyLegacyCapabilitySlots(
  value: Record<string, unknown>,
  slots: unknown[],
): unknown[] {
  return slots.filter((slot) => {
    const normalized = slot === 'model' ? 'cindy' : slot;
    if (normalized === 'tool') return value.tools !== undefined;
    if (normalized === 'panel') return value.panel !== undefined;
    if (normalized === 'cindy') return value.cindy !== undefined || value.model !== undefined;
    if (normalized === 'subscribe') return value.subscribe !== undefined;
    if (normalized === 'node') return value.node !== undefined;
    if (normalized === 'network') return value.network !== undefined;
    if (normalized === 'preview') return value.preview !== undefined;
    if (normalized === 'skill') return value.skill !== undefined;
    return true;
  });
}

export function validateStoredGhostManifest(value: unknown):
  { ok: true; manifest: GhostManifest } | { ok: false; reason: string } {
  return validateWithStoredMcpApps(value, raw => validateGhostManifestInput(raw, true));
}

export function validateGhostManifest(value: unknown): ManifestValidation {
  return validateGhostManifestInput(value, false);
}

function validateGhostManifestInput(value: unknown, preserveHistoricalParameterSize: boolean): ManifestValidation {
  const preparation = prepareGhostManifestForValidation(value);
  if (!preparation.ok) return preparation;
  const prepared = preparation.prepared;
  const raw = prepared.raw;
  if (raw.mail !== undefined && raw.mail !== true) return { ok: false, reason: 'mail 出现时必须是 true' };
  const reader = raw.mailReader as Record<string, unknown> | undefined;
  if (raw.mailReader !== undefined && (!reader || typeof reader !== 'object' ||
      typeof reader.tool !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(reader.tool) ||
      (reader.markRead !== undefined && reader.markRead !== true) ||
      !Array.isArray(reader.hosts) || !reader.hosts.length || reader.hosts.length > 16 ||
      !reader.hosts.every(h => typeof h === 'string' && h.length <= 253 && /^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/.test(h)))) {
    return { ok: false, reason: 'mailReader 必须声明合法的 tool 与 hosts' };
  }
  if (reader && (raw.mail !== true || !Array.isArray(raw.tools) ||
      !raw.tools.some(tool => isPlainObject(tool) && tool.name === reader.tool))) {
    return { ok: false, reason: 'mailReader 必须同时声明 mail: true 与对应的 tools 工具' };
  }
  if (!isValidGhostId(raw.id)) {
    return {
      ok: false,
      reason: 'id 必须是 1–32 位小写字母/数字/连字符(不能以连字符开头或使用 Windows 设备保留名)',
    };
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 64) {
    return { ok: false, reason: 'name 必须是 1–64 字符的非空字符串' };
  }
  if (
    typeof raw.version !== 'string' ||
    raw.version.trim().length === 0 ||
    raw.version.length > 32
  ) {
    return { ok: false, reason: 'version 必须是 1–32 字符的非空字符串' };
  }
  if (raw.releaseNotes !== undefined && typeof raw.releaseNotes !== 'string') {
    return { ok: false, reason: 'releaseNotes 必须是纯文本字符串' };
  }
  if (
    raw.minCindyVersion !== undefined &&
    (typeof raw.minCindyVersion !== 'string' || !isValidCindyVersion(raw.minCindyVersion))
  ) {
    return { ok: false, reason: 'minCindyVersion 必须是合法的 SemVer 字符串' };
  }
  if (raw.kind !== undefined && raw.kind !== 'chip') {
    return {
      ok: false,
      reason: `kind 必须是 "chip" 或省略(缺省即 chip),得到 ${JSON.stringify(raw.kind)}(意识只有芯片一种形态,declaration 已移除)`,
    };
  }
  if (
    raw.author !== undefined &&
    (typeof raw.author !== 'string' || raw.author.trim().length === 0 || raw.author.length > 64)
  ) {
    return { ok: false, reason: 'author 必须是 1–64 字符的非空字符串' };
  }
  const declaredFilePathFolds = [
    GHOST_MANIFEST_FILE,
    raw.entry,
    raw.icon,
    raw.settingsHtml,
    isPlainObject(raw.panel) ? raw.panel.html : undefined,
    isPlainObject(raw.mainView) ? raw.mainView.html : undefined,
    isPlainObject(raw.taskView) ? raw.taskView.html : undefined,
    isPlainObject(raw.node) ? raw.node.entry : undefined,
    ...(isPlainObject(raw.node) && Array.isArray(raw.node.entries) ? raw.node.entries : []),
  ]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase());
  const isSameOrDescendant = (path: string, ancestor: string): boolean =>
    path === ancestor || path.startsWith(`${ancestor}/`);
  const pathsConflict = (left: string, right: string): boolean =>
    isSameOrDescendant(left, right) || isSameOrDescendant(right, left);
  let locales: GhostManifest['locales'];
  if (raw.locales !== undefined) {
    if (!isPlainObject(raw.locales)) {
      return {
        ok: false,
        reason: 'locales 必须是语言到 locale JSON 路径的对象',
      };
    }
    const unknownLocale = Object.keys(raw.locales).find(
      (locale) => !(GHOST_LOCALES as readonly string[]).includes(locale),
    );
    if (unknownLocale) {
      return {
        ok: false,
        reason: `locales 含宿主不支持的语言 ${JSON.stringify(unknownLocale)}(可用:${GHOST_LOCALES.join(' / ')})`,
      };
    }
    if (raw.locales.en === undefined) {
      return {
        ok: false,
        reason: 'locales 必须提供 en，作为所有不支持语言的固定回退',
      };
    }
    const normalized: Partial<Record<GhostLocale, string>> = {};
    const seenPaths: string[] = [];
    const skillDirFolds = (
      isPlainObject(raw.skill) && Array.isArray(raw.skill.items) ? raw.skill.items : []
    )
      .map((item) => (isPlainObject(item) ? item.dir : undefined))
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.toLowerCase());
    const manualDirFolds = (
      isPlainObject(raw.manual) && Array.isArray(raw.manual.items) ? raw.manual.items : []
    )
      .map((item) => (isPlainObject(item) ? item.dir : undefined))
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.toLowerCase());
    for (const locale of GHOST_LOCALES) {
      const localePath = raw.locales[locale];
      if (localePath === undefined) continue;
      if (
        typeof localePath !== 'string' ||
        !isSafeGhostRelativePath(localePath) ||
        !localePath.toLowerCase().endsWith('.json')
      ) {
        return {
          ok: false,
          reason: `locales.${locale} 必须是安装目录内以 .json 结尾的安全相对路径`,
        };
      }
      const normalizedLocalePath = localePath.toLowerCase();
      const conflictsWithFile = declaredFilePathFolds.some((path) =>
        pathsConflict(path, normalizedLocalePath),
      );
      const conflictsWithSkillDir = skillDirFolds.some((dir) =>
        isSameOrDescendant(dir, normalizedLocalePath),
      );
      const conflictsWithManualDir = manualDirFolds.some((dir) =>
        pathsConflict(dir, normalizedLocalePath),
      );
      if (conflictsWithFile || conflictsWithSkillDir || conflictsWithManualDir) {
        return {
          ok: false,
          reason: `locales.${locale} 路径 ${JSON.stringify(localePath)} 与插件其他声明文件大小写折叠后冲突`,
        };
      }
      if (seenPaths.includes(normalizedLocalePath)) {
        return {
          ok: false,
          reason: `locales 含重复路径 ${JSON.stringify(localePath)}`,
        };
      }
      if (
        seenPaths.some(
          (path) =>
            isSameOrDescendant(path, normalizedLocalePath) ||
            isSameOrDescendant(normalizedLocalePath, path),
        )
      ) {
        return {
          ok: false,
          reason: `locales.${locale} 路径 ${JSON.stringify(localePath)} 与其他 locale 文件存在祖先路径冲突`,
        };
      }
      seenPaths.push(normalizedLocalePath);
      normalized[locale] = localePath;
    }
    locales = {
      ...normalized,
      en: normalized.en!,
    };
  }
  let readme: GhostManifest['readme'];
  if (raw.readme !== undefined) {
    const localeFolds = Object.values(locales ?? {}).map((path) => path.toLowerCase());
    const contentDirFolds = [raw.skill, raw.manual]
      .flatMap((decl) => (isPlainObject(decl) && Array.isArray(decl.items) ? decl.items : []))
      .map((item) => (isPlainObject(item) ? item.dir : undefined))
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.toLowerCase());
    const result = validateGhostReadmeDeclaration(
      raw.readme,
      (fold) =>
        [...declaredFilePathFolds, ...localeFolds].some((path) => pathsConflict(path, fold)) ||
        contentDirFolds.some((dir) => pathsConflict(dir, fold)),
    );
    if (!result.ok) return result;
    readme = result.readme;
  }
  if (
    raw.description !== undefined &&
    (typeof raw.description !== 'string' ||
      raw.description.trim().length === 0 ||
      raw.description.length > GHOST_MANIFEST_SUMMARY_MAX_CHARS)
  ) {
    return {
      ok: false,
      reason: `description 必须是 1–${GHOST_MANIFEST_SUMMARY_MAX_CHARS} 字符的非空字符串`,
    };
  }
  if (
    raw.whenToUse !== undefined &&
    (typeof raw.whenToUse !== 'string' ||
      raw.whenToUse.trim().length === 0 ||
      raw.whenToUse.length > GHOST_MANIFEST_SUMMARY_MAX_CHARS)
  ) {
    return {
      ok: false,
      reason: `whenToUse 必须是 1–${GHOST_MANIFEST_SUMMARY_MAX_CHARS} 字符的非空字符串`,
    };
  }
  if (raw.icon !== undefined) {
    if (!isSafeGhostRelativePath(raw.icon)) {
      return { ok: false, reason: 'icon 必须是安装目录内的安全相对路径' };
    }
    if (ghostIconMimeType(raw.icon) === null) {
      return {
        ok: false,
        reason: `icon 扩展名不受支持(可用:${Object.keys(GHOST_ICON_MIME_BY_EXT).join(' / ')})`,
      };
    }
  }
  let panel: GhostPanelDecl | undefined;
  if (raw.panel !== undefined) {
    const p = raw.panel;
    if (!isPlainObject(p)) return { ok: false, reason: 'panel 必须是对象' };
    if (
      p.title !== undefined &&
      (typeof p.title !== 'string' || p.title.length === 0 || p.title.length > 64)
    ) {
      return { ok: false, reason: 'panel.title 必须是 1–64 字符的字符串' };
    }
    if (!isSafeGhostRelativePath(p.html)) {
      return {
        ok: false,
        reason: 'panel.html 必填,且必须是安装目录内的安全相对路径',
      };
    }
    if (
      p.minWidth !== undefined &&
      (typeof p.minWidth !== 'number' ||
        !Number.isFinite(p.minWidth) ||
        p.minWidth < 120 ||
        p.minWidth > 1200)
    ) {
      return { ok: false, reason: 'panel.minWidth 必须是 120–1200 之间的数字' };
    }
    if (
      p.defaultFraction !== undefined &&
      (typeof p.defaultFraction !== 'number' ||
        !Number.isFinite(p.defaultFraction) ||
        p.defaultFraction < 0.05 ||
        p.defaultFraction > 0.8)
    ) {
      return {
        ok: false,
        reason: 'panel.defaultFraction 必须是 0.05–0.8 之间的数字',
      };
    }
    if (p.position !== undefined) {
      if (!(GHOST_PANEL_POSITIONS as readonly string[]).includes(p.position as string)) {
        return {
          ok: false,
          reason: `panel.position 必须是 ${GHOST_PANEL_POSITIONS.join(' / ')}`,
        };
      }
      if (p.position === 'tab' && (p.minWidth !== undefined || p.defaultFraction !== undefined)) {
        return {
          ok: false,
          reason:
            "panel.minWidth / panel.defaultFraction 仅停靠形态(left / right / top / bottom)有效,position:'tab' 时请移除",
        };
      }
    }
    panel = {
      ...unknownDeclarationFields(p, ['title', 'position', 'html', 'minWidth', 'defaultFraction']),
      ...(p.title !== undefined ? { title: p.title as string } : {}),
      ...(p.position !== undefined ? { position: p.position as GhostPanelPosition } : {}),
      html: p.html as string,
      ...(p.minWidth !== undefined ? { minWidth: p.minWidth as number } : {}),
      ...(p.defaultFraction !== undefined ? { defaultFraction: p.defaultFraction as number } : {}),
    };
  }

  let mainView: GhostMainViewDecl | undefined;
  if (raw.mainView !== undefined) {
    if (!isPlainObject(raw.mainView)) {
      return { ok: false, reason: 'mainView 必须是对象' };
    }
    if (
      raw.mainView.title !== undefined &&
      (typeof raw.mainView.title !== 'string' ||
        raw.mainView.title.trim().length === 0 ||
        raw.mainView.title.length > 64)
    ) {
      return {
        ok: false,
        reason: 'mainView.title 必须是 1–64 字符的非空字符串',
      };
    }
    if (
      raw.mainView.icon !== undefined &&
      !(GHOST_MAIN_VIEW_ICONS as readonly unknown[]).includes(raw.mainView.icon)
    ) {
      return {
        ok: false,
        reason: `mainView.icon 必须是以下系统图标之一:${GHOST_MAIN_VIEW_ICONS.join(' / ')}`,
      };
    }
    if (!isSafeGhostRelativePath(raw.mainView.html)) {
      return {
        ok: false,
        reason: 'mainView.html 必填，且必须是安装目录内的安全相对路径',
      };
    }
    if (
      raw.mainView.open !== undefined &&
      !(GHOST_MAIN_VIEW_OPEN_MODES as readonly unknown[]).includes(raw.mainView.open)
    ) {
      return {
        ok: false,
        reason: `mainView.open 必须是 ${GHOST_MAIN_VIEW_OPEN_MODES.join(' / ')}`,
      };
    }
    if (raw.mainView.multiple !== undefined && raw.mainView.multiple !== true) {
      return { ok: false, reason: 'mainView.multiple 只接受字面量 true(不需要时省略)' };
    }
    if (raw.mainView.side !== undefined) {
      if (raw.mainView.open !== 'sidebar') {
        return { ok: false, reason: "mainView.side 只在 open:'sidebar' 时有效,其它打开方式请移除" };
      }
      if (!(GHOST_TAB_SIDES as readonly unknown[]).includes(raw.mainView.side)) {
        return { ok: false, reason: `mainView.side 必须是 ${GHOST_TAB_SIDES.join(' / ')}` };
      }
    }
    mainView = {
      ...unknownDeclarationFields(raw.mainView, ['html', 'title', 'icon', 'preferredIcon', 'navIcon', 'open', 'side', 'multiple']),
      ...(isGhostNavIconPath(raw.mainView.navIcon) ? { navIcon: raw.mainView.navIcon } : {}),
      ...(typeof raw.mainView.preferredIcon === 'string' ? { preferredIcon: raw.mainView.preferredIcon } : {}),
      ...(raw.mainView.title !== undefined ? { title: raw.mainView.title } : {}),
      ...(raw.mainView.icon !== undefined ? { icon: raw.mainView.icon as GhostMainViewIcon } : {}),
      ...(raw.mainView.open !== undefined
        ? { open: raw.mainView.open as GhostMainViewOpenMode }
        : {}),
      ...(raw.mainView.side !== undefined ? { side: raw.mainView.side as GhostTabSide } : {}),
      ...(raw.mainView.multiple === true ? { multiple: true as const } : {}),
      html: raw.mainView.html,
    };
  }

  let taskView: GhostTaskViewDecl | undefined;
  if (raw.taskView !== undefined) {
    if (!isPlainObject(raw.taskView)) {
      return { ok: false, reason: 'taskView 必须是对象' };
    }
    if (
      raw.taskView.title !== undefined &&
      (typeof raw.taskView.title !== 'string' ||
        raw.taskView.title.trim().length === 0 ||
        raw.taskView.title.length > 64)
    ) {
      return { ok: false, reason: 'taskView.title 必须是 1–64 字符的非空字符串' };
    }
    if (!isSafeGhostRelativePath(raw.taskView.html)) {
      return { ok: false, reason: 'taskView.html 必填，且必须是安装目录内的安全相对路径' };
    }
    if (raw.taskView.remote !== undefined && raw.taskView.remote !== true) {
      return { ok: false, reason: 'taskView.remote 只接受 true' };
    }
    taskView = {
      ...unknownDeclarationFields(raw.taskView, ['html', 'title', 'remote']),
      ...(raw.taskView.title !== undefined ? { title: raw.taskView.title } : {}),
      html: raw.taskView.html,
      ...(raw.taskView.remote === true ? { remote: true as const } : {}),
    };
  }

  if (!isSafeGhostRelativePath(raw.entry)) {
    return {
      ok: false,
      reason: '必须提供 entry(安装目录内的安全相对路径,电子脑逻辑入口)',
    };
  }
  if (
    raw.launch !== undefined &&
    !(GHOST_LAUNCH_MODES as readonly string[]).includes(raw.launch as string)
  ) {
    return {
      ok: false,
      reason: `launch 必须是 ${GHOST_LAUNCH_MODES.join(' / ')}`,
    };
  }
  if (raw.settingsHtml !== undefined && !isSafeGhostRelativePath(raw.settingsHtml)) {
    return { ok: false, reason: 'settingsHtml 必须是安装目录内的安全相对路径' };
  }
  if (raw.showTaskPreferences !== undefined && typeof raw.showTaskPreferences !== 'boolean') {
    return { ok: false, reason: 'showTaskPreferences 必须是布尔值' };
  }
  if (raw.githubRelease !== undefined && !preserveHistoricalParameterSize && !getGhostGithubReleaseRepository(raw)) {
    return { ok: false, reason: 'githubRelease requires settingsHtml and a GitHub owner/repository' };
  }
  if (raw.imEntrance !== undefined && !preserveHistoricalParameterSize) {
    if (typeof raw.imEntrance !== 'boolean') return { ok: false, reason: 'imEntrance 必须是布尔值' };
    const imAgent = raw.agent as Record<string, unknown> | undefined;
    if (raw.imEntrance && (imAgent?.tasks !== true || imAgent?.targets !== true)) {
      return { ok: false, reason: 'imEntrance: true 需要同时声明 agent.tasks 与 agent.targets' };
    }
  }
  const rawImEntranceMetadata = raw.imEntranceMetadata;
  const imEntranceName = raw.imEntrance === true
    && rawImEntranceMetadata && typeof rawImEntranceMetadata === 'object' && !Array.isArray(rawImEntranceMetadata)
    && Object.keys(rawImEntranceMetadata).length === 1
    && 'name' in rawImEntranceMetadata && typeof rawImEntranceMetadata.name === 'string'
    && !/[\u0000-\u001f\u007f]/u.test(rawImEntranceMetadata.name)
    ? rawImEntranceMetadata.name.trim() : '';
  const imEntranceMetadata = imEntranceName && imEntranceName.length <= 80 ? { name: imEntranceName } : undefined;
  if (rawImEntranceMetadata !== undefined && !imEntranceMetadata && !preserveHistoricalParameterSize) {
    return { ok: false, reason: 'imEntranceMetadata 需要 imEntrance: true 和 1–80 字符的平台名称' };
  }

  if (raw.settingsHeight !== undefined) {
    if (raw.settingsHtml === undefined) {
      return {
        ok: false,
        reason: '声明了 settingsHeight 但没有 settingsHtml——没有界面就没有高度可言',
      };
    }
    if (
      typeof raw.settingsHeight !== 'number' ||
      !Number.isFinite(raw.settingsHeight) ||
      raw.settingsHeight < 160 ||
      raw.settingsHeight > 800
    ) {
      return { ok: false, reason: 'settingsHeight 必须是 160–800 之间的数字' };
    }
  }
  if (!Array.isArray(raw.slots)) {
    return { ok: false, reason: 'schemaVersion 2 的 slots 必须是数组' };
  }
  const slots: LegacyGhostSlot[] = [];
  for (const s of raw.slots) {
    const name = s === 'model' ? 'cindy' : s;
    if (typeof name !== 'string' || !GHOST_SLOT_NAME_RE.test(name)) {
      return {
        ok: false,
        reason: `slots 含格式非法的卡槽名称 ${JSON.stringify(s)}`,
      };
    }
    if (slots.includes(name)) {
      return { ok: false, reason: `slots 含重复卡槽 ${JSON.stringify(s)}` };
    }
    slots.push(name);
  }
  if (panel !== undefined && !slots.includes('panel')) {
    return { ok: false, reason: '声明了 panel 但 slots 未包含 "panel"' };
  }
  if (slots.includes('panel') && panel === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "panel" 但缺少 panel(面板由意识自绘,html 必填)',
    };
  }
  if (mainView !== undefined && !slots.includes('main-view')) {
    return { ok: false, reason: '声明了 mainView 但 slots 未包含 "main-view"' };
  }
  if (slots.includes('main-view') && mainView === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "main-view" 但缺少 mainView(html 必填)',
    };
  }
  if (taskView !== undefined && !slots.includes('task-view')) {
    return { ok: false, reason: '声明了 taskView 但 slots 未包含 "task-view"' };
  }
  if (slots.includes('task-view') && taskView === undefined) {
    return { ok: false, reason: 'slots 声明了 "task-view" 但缺少 taskView(html 必填)' };
  }
  if (taskView?.remote === true && !slots.includes('live-screen')) {
    return { ok: false, reason: 'taskView.remote 需要同时声明 liveScreen: true' };
  }
  if (slots.includes('badge') && panel === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "badge" 但缺少 panel——未读点必须有可打开的面板内容',
    };
  }

  let card: GhostCardNeeds | undefined;
  if (raw.card !== undefined) {
    if (!isPlainObject(raw.card)) {
      return {
        ok: false,
        reason: 'card 能力详单必须是对象(如 { "externalLinks": true })',
      };
    }
    if (!slots.includes('card')) {
      return {
        ok: false,
        reason: '声明了 card 能力详单但 slots 未包含 "card"',
      };
    }
    const cardRaw = raw.card as Record<string, unknown>;
    if (cardRaw.externalLinks !== undefined && typeof cardRaw.externalLinks !== 'boolean') {
      return { ok: false, reason: 'card.externalLinks 必须是布尔值' };
    }
    const cardExtensions = unknownDeclarationFields(cardRaw, ['externalLinks']);
    if (cardRaw.externalLinks === true || Object.keys(cardExtensions).length > 0) {
      card = { ...cardExtensions, ...(cardRaw.externalLinks === true ? { externalLinks: true } : {}) };
    }
  }

  let tools: GhostToolDecl[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.length > GHOST_TOOLS_MAX) {
      return { ok: false, reason: `tools 必须是 1–${GHOST_TOOLS_MAX} 项的数组` };
    }
    tools = [];
    const seenNames = new Set<string>();
    for (const t of raw.tools) {
      if (!isPlainObject(t)) return { ok: false, reason: 'tools 每项必须是对象' };
      if (typeof t.name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(t.name)) {
        return {
          ok: false,
          reason: 'tools[].name 必须是小写字母开头的 1–64 位小写/数字/下划线/连字符',
        };
      }
      if (seenNames.has(t.name))
        return {
          ok: false,
          reason: `tools 含重名工具 ${JSON.stringify(t.name)}`,
        };
      seenNames.add(t.name);
      if (
        typeof t.description !== 'string' ||
        t.description.trim().length === 0 ||
        t.description.length > 1024
      ) {
        return {
          ok: false,
          reason: 'tools[].description 必须是 1–1024 字符的非空字符串',
        };
      }
      if (t.parameters !== undefined) {
        if (!isPlainObject(t.parameters))
          return {
            ok: false,
            reason: 'tools[].parameters 必须是对象(JSON Schema)',
          };
        try {
          const serialized = JSON.stringify(t.parameters);
          const size = preserveHistoricalParameterSize
            ? serialized.length
            : new TextEncoder().encode(serialized).length;
          if (size > 16_384) {
            return { ok: false, reason: 'tools[].parameters 过大(上限 16KB)' };
          }
        } catch {
          return { ok: false, reason: 'tools[].parameters 必须可序列化' };
        }
      }
      if (t.approval !== undefined && t.approval !== 'auto' && t.approval !== 'each-call') {
        return { ok: false, reason: 'tools[].approval 必须是 auto 或 each-call' };
      }
      tools.push({
        name: t.name,
        description: t.description,
        ...(prepared.schemaVersion === 3 && t.exposure === 'startup' ? { exposure: 'startup' as const } : {}),
        ...(t.approval !== undefined ? { approval: t.approval as 'auto' | 'each-call' } : {}),
        ...(t.parameters !== undefined
          ? { parameters: t.parameters as Record<string, unknown> }
          : {}),
      });
    }
  }
  if (tools !== undefined && !slots.includes('tool')) {
    return { ok: false, reason: '声明了 tools 但 slots 未包含 "tool"' };
  }
  if (slots.includes('tool') && tools === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "tool" 但缺少 tools(注册什么工具要写清楚)',
    };
  }

  const cindyRaw =
    raw.cindy !== undefined ? raw.cindy : prepared.schemaVersion === 2 ? raw.model : undefined;
  let cindy: GhostCindyNeeds | undefined;
  if (cindyRaw !== undefined) {
    if (!isPlainObject(cindyRaw)) {
      return {
        ok: false,
        reason: 'cindy 能力详单必须是对象(如 { "image": ["generate"] })',
      };
    }
    if (!slots.includes('cindy')) {
      return {
        ok: false,
        reason: '声明了 cindy 能力详单但 slots 未包含 "cindy"',
      };
    }
    cindy = unknownDeclarationFields(cindyRaw, ['image', 'video', 'media', 'text', 'embed', 'models', 'search', 'oneshotModel']);
    const actionTable: Record<string, readonly string[]> = {
      image: GHOST_MODEL_IMAGE_ACTIONS,
      video: GHOST_MODEL_VIDEO_ACTIONS,
      media: GHOST_CINDY_MEDIA_ACTIONS,
      text: GHOST_CINDY_TEXT_ACTIONS,
      embed: GHOST_CINDY_EMBED_ACTIONS,
      models: GHOST_CINDY_MODELS_ACTIONS,
      search: GHOST_CINDY_SEARCH_ACTIONS,
    };
    for (const [category, actionsRaw] of Object.entries(cindyRaw)) {
      if (category === 'oneshotModel') continue;
      if (!Object.hasOwn(actionTable, category)) continue;
      if (category === 'models' && preserveHistoricalParameterSize && !isGhostCindyModelActionsDeclaration(actionsRaw)) {
        Object.assign(cindy, { models: actionsRaw });
        continue;
      }

      if (!Array.isArray(actionsRaw) || actionsRaw.length === 0) {
        return { ok: false, reason: `cindy.${category} 必须是非空数组` };
      }
      const actions: string[] = [];
      for (const a of actionsRaw) {
        if (typeof a !== 'string' || !GHOST_SLOT_NAME_RE.test(a)) {
          return {
            ok: false,
            reason: `cindy.${category} 动作必须是合法的能力标识: ${JSON.stringify(a)}`,
          };
        }
        if (actions.includes(a)) {
          return {
            ok: false,
            reason: `cindy.${category} 含重复动作 ${JSON.stringify(a)}`,
          };
        }
        actions.push(a);
      }
      if (category === 'image') cindy.image = actions as GhostModelImageAction[];
      else if (category === 'video') cindy.video = actions as GhostModelVideoAction[];
      else if (category === 'media') cindy.media = actions as GhostCindyMediaAction[];
      else if (category === 'text') cindy.text = actions as GhostCindyTextAction[];
      else if (category === 'embed') cindy.embed = actions as GhostCindyEmbedAction[];
      else if (category === 'models') cindy.models = actions as GhostCindyModelsAction[];
      else if (category === 'search') cindy.search = actions as GhostCindySearchAction[];
      else
        return {
          ok: false,
          reason: `cindy 能力类目 ${JSON.stringify(category)} 尚未接线(协议缺陷)`,
        };
    }
    if (Object.keys(cindy).filter((key) => key !== 'oneshotModel').length === 0) {
      return { ok: false, reason: 'cindy 能力详单不能是空对象' };
    }
    const oneshotModelRaw = cindyRaw.oneshotModel;
    if (oneshotModelRaw !== undefined) {
      if (
        typeof oneshotModelRaw !== 'string' ||
        oneshotModelRaw.trim().length === 0 ||
        oneshotModelRaw.length > 128
      ) {
        return {
          ok: false,
          reason: 'cindy.oneshotModel 必须是 1–128 字符的目录模型 id(如 "codex/gpt-5.5")',
        };
      }
      if (!cindy.text?.includes('oneshot')) {
        return {
          ok: false,
          reason: 'cindy.oneshotModel 必须与 text 含 "oneshot" 成对声明(它是快问快答的偏好模型)',
        };
      }
      cindy.oneshotModel = oneshotModelRaw.trim();
    }
    if (cindy.search?.includes('web') && (!slots.includes('tool') || tools === undefined)) {
      return {
        ok: false,
        reason: 'cindy.search.web 只允许由真实 tool-call 触发，必须同时声明 "tool" 槽和 tools',
      };
    }
  }

  if (raw.routineEvents !== undefined && prepared.schemaVersion !== 3) {
    return { ok: false, reason: 'routineEvents requires schemaVersion 3' };
  }
  const routineEvents = raw.routineEvents === undefined ? undefined : parseGhostRoutineEvents(raw.routineEvents);
  if (routineEvents === null) return { ok: false, reason: 'Invalid routineEvents declaration' };
  const models = raw.models === undefined ? undefined : parseGhostModelsNeeds(raw.models);
  if (models === null) return { ok: false, reason: 'models must be { "types": [...] } with unique type names' };
  const systemPrompt = prepared.schemaVersion === 3 && raw.systemPrompt !== undefined
    ? parseGhostSystemPromptFragments(raw.systemPrompt) : undefined;
  if (raw.systemPrompt !== undefined && !systemPrompt && !preserveHistoricalParameterSize) {
    return { ok: false, reason: 'systemPrompt 必须是 v3 静态片段数组，含唯一 id、text、整数 order、scope: selected-task' };
  }
  let subscribe: GhostSubscribeNeeds | undefined;
  if (raw.subscribe !== undefined) {
    if (!isPlainObject(raw.subscribe)) {
      return {
        ok: false,
        reason: 'subscribe 订阅详单必须是对象(如 { "topics": ["turn"] })',
      };
    }
    if (!slots.includes('subscribe')) {
      return {
        ok: false,
        reason: '声明了 subscribe 订阅详单但 slots 未包含 "subscribe"',
      };
    }
    const subRaw = raw.subscribe as Record<string, unknown>;
    subscribe = unknownDeclarationFields(subRaw, ['topics', 'hooks', 'defaultOn', 'resultFilter']);
    for (const field of ['topics', 'hooks'] as const) {
      const listRaw = subRaw[field];
      if (listRaw === undefined) continue;
      if (!Array.isArray(listRaw) || listRaw.length === 0) {
        return { ok: false, reason: `subscribe.${field} 必须是非空数组` };
      }
      const list: string[] = [];
      for (const item of listRaw) {
        if (typeof item !== 'string' || !GHOST_SLOT_NAME_RE.test(item)) {
          return {
            ok: false,
            reason: `subscribe.${field} 必须包含合法的事件标识: ${JSON.stringify(item)}`,
          };
        }
        if (list.includes(item)) {
          return {
            ok: false,
            reason: `subscribe.${field} 含重复项 ${JSON.stringify(item)}`,
          };
        }
        list.push(item);
      }
      if (field === 'topics') subscribe.topics = list as GhostSubscribeTopic[];
      else subscribe.hooks = list as GhostSubscribeHook[];
    }
    if (subRaw.defaultOn !== undefined) {
      const validDefaultOn = subRaw.defaultOn === true && !!subscribe.hooks?.length &&
        subscribe.hooks.every((hook) => (GHOST_RUNTIME_DEFAULT_ON_HOOKS as readonly string[]).includes(hook));
      if (validDefaultOn) {
        subscribe.defaultOn = true;
      } else if (!preserveHistoricalParameterSize) {
        return {
          ok: false,
          reason: 'subscribe.defaultOn 只能是 true，且 hooks 只能声明优化节点(will-model-request、did-tool-result)',
        };
      }
    }
    if (subRaw.resultFilter !== undefined) {
      const parsedFilter = parseGhostSubscribeResultFilter(subRaw.resultFilter);
      const validFilter = parsedFilter !== null && !!subscribe.hooks?.includes('did-tool-result');
      if (validFilter) {
        subscribe.resultFilter = parsedFilter;
      } else if (!preserveHistoricalParameterSize) {
        return {
          ok: false,
          reason: 'subscribe.resultFilter 仅支持 did-tool-result，且至少包含非负整数 minChars 或 maxChars（minChars <= maxChars）',
        };
      }
    }
    if (Object.keys(subscribe).length === 0) {
      if (subRaw.defaultOn === undefined && subRaw.resultFilter === undefined) return { ok: false, reason: 'subscribe 订阅详单不能是空对象' };
      subscribe = undefined;
    }
    if (subscribe?.hooks?.some((hook) => (GHOST_SUBSCRIBE_HOOKS as readonly string[]).includes(hook)) && raw.launch !== 'resident') {
      return {
        ok: false,
        reason:
          '声明了 subscribe.hooks(拦截钩子)必须同时声明 launch: "resident"——拦截要求常驻在场,否则每条消息都要等冷启动',
      };
    }
  }

  if (models?.types.includes('route') && !(subscribe?.hooks as readonly string[] | undefined)?.includes('will-start-task')) {
    return { ok: false, reason: 'A route model needs subscribe.hooks to include will-start-task' };
  }

  let network: GhostNetworkNeeds | undefined;
  if (raw.network !== undefined) {
    if (!isPlainObject(raw.network)) {
      return {
        ok: false,
        reason: 'network 详单必须是对象(如 { "hosts": ["api.example.com"] })',
      };
    }
    if (!slots.includes('network')) {
      return {
        ok: false,
        reason: '声明了 network 详单但 slots 未包含 "network"',
      };
    }
    const n = raw.network as Record<string, unknown>;
    const hasConnectionDecls = Array.isArray(n.connections) && n.connections.length > 0;
    if (n.hosts === undefined && !hasConnectionDecls) {
      return {
        ok: false,
        reason: `network.hosts 必须是 1–${GHOST_NETWORK_MAX_HOSTS} 条的数组(仅声明了 network.connections 时才可缺省)`,
      };
    }
    if (
      n.hosts !== undefined &&
      (!Array.isArray(n.hosts) || n.hosts.length > GHOST_NETWORK_MAX_HOSTS)
    ) {
      return {
        ok: false,
        reason: `network.hosts 必须是 1–${GHOST_NETWORK_MAX_HOSTS} 条的数组`,
      };
    }
    if (Array.isArray(n.hosts) && n.hosts.length === 0 && !hasConnectionDecls) {
      return {
        ok: false,
        reason: `network.hosts 必须是 1–${GHOST_NETWORK_MAX_HOSTS} 条的数组(仅声明了 network.connections 时才允许为空)`,
      };
    }
    const hosts: string[] = [];
    for (const h of Array.isArray(n.hosts) ? n.hosts : []) {
      if (typeof h !== 'string' || !isValidGhostNetworkHostPattern(h.trim().toLowerCase())) {
        return {
          ok: false,
          reason: `network.hosts 含非法条目 ${JSON.stringify(h)}(填写域名模式或精确 HTTP(S)/WS(S) origin，不含路径、查询或内嵌凭证)`,
        };
      }
      const host = h.trim().toLowerCase();
      if (hosts.includes(host)) {
        return {
          ok: false,
          reason: `network.hosts 含重复条目 ${JSON.stringify(h)}`,
        };
      }
      hosts.push(host);
    }
    let secrets: GhostSecretDecl[] | undefined;
    if (n.secrets !== undefined) {
      if (
        !Array.isArray(n.secrets) ||
        n.secrets.length === 0 ||
        n.secrets.length > GHOST_NETWORK_MAX_SECRETS
      ) {
        return {
          ok: false,
          reason: `network.secrets 必须是 1–${GHOST_NETWORK_MAX_SECRETS} 条的数组`,
        };
      }
      secrets = [];
      const seenKeys = new Set<string>();
      for (const s of n.secrets) {
        if (!isPlainObject(s)) return { ok: false, reason: 'network.secrets 每项必须是对象' };
        if (typeof s.key !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(s.key)) {
          return {
            ok: false,
            reason: 'network.secrets[].key 必须是小写字母开头的 1–32 位小写/数字/下划线',
          };
        }
        if (seenKeys.has(s.key)) {
          return {
            ok: false,
            reason: `network.secrets 含重复 key ${JSON.stringify(s.key)}`,
          };
        }
        seenKeys.add(s.key);
        if (typeof s.label !== 'string' || s.label.trim().length === 0 || s.label.length > 64) {
          return {
            ok: false,
            reason: 'network.secrets[].label 必须是 1–64 字符的非空字符串',
          };
        }
        let source: GhostSecretSource | undefined;
        if (s.source !== undefined) {
          if (
            typeof s.source !== 'string' ||
            !(GHOST_SECRET_SOURCES as readonly string[]).includes(s.source)
          ) {
            return {
              ok: false,
              reason: `network.secrets[].source 仅支持 ${GHOST_SECRET_SOURCES.join(' / ')}(缺省 user)`,
            };
          }
          if (s.source === 'login-email') source = 'login-email';
          if (s.source === 'oauth') source = 'oauth';
          if (s.source === 'login-feishu-token') source = 'login-feishu-token';
          if (s.source === 'oidc-token') source = 'oidc-token';
          if (s.source === 'gh-cli') source = 'gh-cli';
        }
        if (s.input !== undefined && s.input !== 'ghost') {
          return {
            ok: false,
            reason:
              'network.secrets[].input 已退役:宿主收单不存在,用户填写的凭证一律由意识 settingsHtml 收单(删掉 input 字段即可;唯一可接受的遗留值是 "ghost")',
          };
        }
        const loginDerived = source === 'login-email' || source === 'login-feishu-token';
        const oidcManaged = source === 'oidc-token';
        const ghCliManaged = source === 'gh-cli';
        if (s.input === 'ghost' && (loginDerived || oidcManaged || ghCliManaged)) {
          return {
            ok: false,
            reason: `source: ${source} 的凭证不允许标注 input: ghost(Host 托管凭证没有输入,谈不上谁收单)`,
          };
        }
        if (!loginDerived && !oidcManaged && raw.settingsHtml === undefined) {
          return {
            ok: false,
            reason:
              'network.secrets 声明了用户填写的凭证时必须同时声明 settingsHtml(凭证由意识设置界面收单,没有界面就没人收单;宿主渲染输入行已退役)',
          };
        }
        if (loginDerived && s.url !== undefined) {
          return {
            ok: false,
            reason: `network.secrets[].source 为 ${source} 时不允许声明 url(值取自主机登录态,没有"前往控制台"可去)`,
          };
        }
        if (loginDerived && s.exchange !== undefined) {
          return {
            ok: false,
            reason: `network.secrets[].source 为 ${source} 时不允许声明 exchange(登录态凭证不外送交换端点)`,
          };
        }
        if (oidcManaged && s.url !== undefined) {
          return {
            ok: false,
            reason: 'network.secrets[].source 为 oidc-token 时不允许声明 url(令牌由 Host 按需签发)',
          };
        }
        if (oidcManaged && s.exchange !== undefined) {
          return {
            ok: false,
            reason:
              'network.secrets[].source 为 oidc-token 时不允许声明 exchange(不允许把 Connection JWT 转交给第三方端点)',
          };
        }
        if (ghCliManaged && s.exchange !== undefined) {
          return {
            ok: false,
            reason:
              'network.secrets[].source 为 gh-cli 时不允许声明 exchange(不允许把 GitHub 登录令牌转交给第三方端点)',
          };
        }
        if (
          s.hint !== undefined &&
          (typeof s.hint !== 'string' || s.hint.trim().length === 0 || s.hint.length > 200)
        ) {
          return {
            ok: false,
            reason: 'network.secrets[].hint 必须是 1–200 字符的非空字符串',
          };
        }
        if (s.url !== undefined) {
          if (typeof s.url !== 'string' || s.url.length === 0 || s.url.length > 200) {
            return {
              ok: false,
              reason: 'network.secrets[].url 必须是 1–200 字符的字符串',
            };
          }
          let parsed: URL;
          try {
            parsed = new URL(s.url);
          } catch {
            return {
              ok: false,
              reason: 'network.secrets[].url 不是合法的绝对地址',
            };
          }
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
            return {
              ok: false,
              reason: 'network.secrets[].url 仅支持 https 且不允许内嵌用户名/密码',
            };
          }
        }
        const injectParse = parseGhostSecretInject(s.inject, s.key, hosts, source);
        if (!injectParse.ok) return injectParse;
        const injections = injectParse.injections;
        let oauth: GhostSecretOauthDecl | undefined;
        if (source === 'oauth' && s.oauth === undefined) {
          return {
            ok: false,
            reason: `network.secrets[${JSON.stringify(s.key)}].oauth 必填(source: oauth 的凭证要声明去哪授权)`,
          };
        }
        if (source !== 'oauth' && s.oauth !== undefined) {
          return {
            ok: false,
            reason: 'network.secrets[].oauth 仅允许在 source: oauth 的凭证上声明',
          };
        }
        if (source === 'oauth' && s.exchange !== undefined) {
          return {
            ok: false,
            reason:
              'network.secrets[].source 为 oauth 时不允许声明 exchange(access token 直接注入,无二段交换)',
          };
        }
        if (s.oauth !== undefined) {
          if (!isPlainObject(s.oauth)) {
            return {
              ok: false,
              reason: `network.secrets[${JSON.stringify(s.key)}].oauth 必须是对象`,
            };
          }
          const oa = s.oauth as Record<string, unknown>;
          const parseHostBoundUrl = (
            raw2: unknown,
            field: string,
          ): { ok: true; url: string } | { ok: false; reason: string } => {
            if (typeof raw2 !== 'string' || raw2.length === 0 || raw2.length > 2048) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 必须是 1–2048 字符的字符串`,
              };
            }
            let parsed2: URL;
            try {
              parsed2 = new URL(raw2);
            } catch {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 不是合法的绝对地址`,
              };
            }
            if (
              parsed2.protocol !== 'https:' ||
              parsed2.port !== '' ||
              parsed2.username ||
              parsed2.password
            ) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 仅支持 https 默认端口且不允许内嵌用户名/密码`,
              };
            }
            if (!hosts.some((pattern) => ghostNetworkHostMatches(pattern, parsed2.hostname))) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 的域名 ${JSON.stringify(parsed2.hostname)} 必须命中 network.hosts 白名单`,
              };
            }
            return { ok: true, url: raw2 };
          };
          const authorizeParsed = parseHostBoundUrl(oa.authorizeUrl, 'authorizeUrl');
          if (!authorizeParsed.ok) return authorizeParsed;
          const tokenParsed = parseHostBoundUrl(oa.tokenUrl, 'tokenUrl');
          if (!tokenParsed.ok) return tokenParsed;
          let deviceAuthorizationUrl: string | undefined;
          if (oa.deviceAuthorizationUrl !== undefined) {
            const deviceParsed = parseHostBoundUrl(oa.deviceAuthorizationUrl, 'deviceAuthorizationUrl');
            if (!deviceParsed.ok) return deviceParsed;
            if (oa.tokenBroker !== undefined || oa.brokerBounce !== undefined) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.deviceAuthorizationUrl 与 tokenBroker / brokerBounce 互斥(broker 只承接授权码交换)',
              };
            }
            deviceAuthorizationUrl = deviceParsed.url;
          }
          if (oa.clientId !== undefined) {
            if (
              typeof oa.clientId !== 'string' ||
              oa.clientId.trim().length === 0 ||
              oa.clientId.length > 200 ||
              /\s/.test(oa.clientId)
            ) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientId 必须是 1–200 字符、不含空白的字符串',
              };
            }
          }
          let oaClientIdAlternatives: string[] | undefined;
          if (oa.clientIdAlternatives !== undefined) {
            if (oa.clientId === undefined) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientIdAlternatives 必须与默认 clientId 一起声明',
              };
            }
            if (
              !Array.isArray(oa.clientIdAlternatives) ||
              oa.clientIdAlternatives.length === 0 ||
              oa.clientIdAlternatives.length > GHOST_OAUTH_CLIENT_ID_ALTERNATIVES_MAX
            ) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.clientIdAlternatives 必须是 1–${GHOST_OAUTH_CLIENT_ID_ALTERNATIVES_MAX} 条的数组`,
              };
            }
            oaClientIdAlternatives = [];
            for (const clientId of oa.clientIdAlternatives) {
              if (
                typeof clientId !== 'string' ||
                clientId.trim().length === 0 ||
                clientId.length > 200 ||
                /\s/.test(clientId)
              ) {
                return {
                  ok: false,
                  reason:
                    'network.secrets[].oauth.clientIdAlternatives 含非法条目(须为 1–200 字符、不含空白的字符串)',
                };
              }
              if (clientId === oa.clientId || oaClientIdAlternatives.includes(clientId)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.clientIdAlternatives 含重复条目 ${JSON.stringify(clientId)}`,
                };
              }
              oaClientIdAlternatives.push(clientId);
            }
          }
          if (oa.clientSecret !== undefined) {
            if (oa.clientId === undefined) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientSecret 必须与 clientId 成对声明',
              };
            }
            if (
              typeof oa.clientSecret !== 'string' ||
              oa.clientSecret.trim().length === 0 ||
              oa.clientSecret.length > 200 ||
              /\s/.test(oa.clientSecret)
            ) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientSecret 必须是 1–200 字符、不含空白的字符串',
              };
            }
          }
          let oaScopes: string[] | undefined;
          if (oa.scopes !== undefined) {
            if (!Array.isArray(oa.scopes) || oa.scopes.length > GHOST_OAUTH_SCOPES_MAX) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.scopes 必须是 ≤${GHOST_OAUTH_SCOPES_MAX} 条的数组`,
              };
            }
            oaScopes = [];
            for (const sc of oa.scopes) {
              if (
                typeof sc !== 'string' ||
                sc.trim().length === 0 ||
                sc.length > 200 ||
                /\s/.test(sc)
              ) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.scopes 含非法条目 ${JSON.stringify(sc)}(1–200 字符、不含空白)`,
                };
              }
              if (oaScopes.includes(sc)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.scopes 含重复条目 ${JSON.stringify(sc)}`,
                };
              }
              oaScopes.push(sc);
            }
          }
          if (oa.pkce !== undefined && typeof oa.pkce !== 'boolean') {
            return {
              ok: false,
              reason: 'network.secrets[].oauth.pkce 必须是布尔值(缺省 true)',
            };
          }
          if (oa.scopeDelimiter !== undefined && oa.scopeDelimiter !== ',') {
            return {
              ok: false,
              reason: 'network.secrets[].oauth.scopeDelimiter 目前只支持 ","(缺省 = 空格拼接)',
            };
          }
          if (
            oa.scopeParam !== undefined &&
            !GHOST_OAUTH_SCOPE_PARAMS.includes(oa.scopeParam as GhostOauthScopeParam)
          ) {
            return {
              ok: false,
              reason:
                'network.secrets[].oauth.scopeParam 目前只支持 "scope" | "user_scope"(缺省 = "scope")',
            };
          }
          const resolvedScopeParam: GhostOauthScopeParam =
            (oa.scopeParam as GhostOauthScopeParam | undefined) ?? 'scope';
          let oaExtra: Record<string, string> | undefined;
          if (oa.extraAuthorizeParams !== undefined) {
            if (!isPlainObject(oa.extraAuthorizeParams)) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.extraAuthorizeParams 必须是对象',
              };
            }
            const entries = Object.entries(oa.extraAuthorizeParams as Record<string, unknown>);
            if (entries.length === 0 || entries.length > GHOST_OAUTH_EXTRA_PARAMS_MAX) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.extraAuthorizeParams 必须是 1–${GHOST_OAUTH_EXTRA_PARAMS_MAX} 条(或省略)`,
              };
            }
            oaExtra = {};
            for (const [pk, pv] of entries) {
              if (!/^[a-z][a-z0-9_]{0,31}$/.test(pk)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.extraAuthorizeParams 键 ${JSON.stringify(pk)} 必须是小写字母开头的 1–32 位小写/数字/下划线`,
                };
              }
              if (GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS.includes(pk) || pk === resolvedScopeParam) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.extraAuthorizeParams 不允许声明协议保留参数 ${JSON.stringify(pk)}`,
                };
              }
              if (typeof pv !== 'string' || pv.length === 0 || pv.length > 200) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.extraAuthorizeParams[${JSON.stringify(pk)}] 必须是 1–200 字符的字符串`,
                };
              }
              oaExtra[pk] = pv;
            }
          }
          if (oa.redirectPort !== undefined) {
            if (
              typeof oa.redirectPort !== 'number' ||
              !Number.isInteger(oa.redirectPort) ||
              oa.redirectPort < 1024 ||
              oa.redirectPort > 65535
            ) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.redirectPort 必须是 1024–65535 的整数',
              };
            }
          }
          if (oa.tokenBroker !== undefined) {
            if (
              typeof oa.tokenBroker !== 'string' ||
              !GHOST_OAUTH_TOKEN_BROKER_RE.test(oa.tokenBroker)
            ) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.tokenBroker 必须是小写字母开头的 1–32 位小写/数字/下划线/连字符',
              };
            }
            if (oa.clientSecret !== undefined) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.tokenBroker 与 clientSecret 互斥(broker 模式下 secret 由服务端持有,不随包分发)',
              };
            }
          }
          if (oaClientIdAlternatives !== undefined && oa.tokenBroker === undefined) {
            return {
              ok: false,
              reason: 'network.secrets[].oauth.clientIdAlternatives 仅允许与 tokenBroker 一起声明',
            };
          }
          let oaBounce: { path: string; callbackPath: string } | undefined;
          if (oa.brokerBounce !== undefined) {
            if (oa.tokenBroker === undefined || oa.redirectPort === undefined) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.brokerBounce 必须与 tokenBroker、redirectPort 同时声明',
              };
            }
            if (!isPlainObject(oa.brokerBounce)) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.brokerBounce 必须是对象',
              };
            }
            const bb = oa.brokerBounce as Record<string, unknown>;
            for (const field of ['path', 'callbackPath'] as const) {
              const v = bb[field];
              if (typeof v !== 'string' || v.length > 128 || !GHOST_OAUTH_BOUNCE_PATH_RE.test(v)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.brokerBounce.${field} 必须是 / 开头的站内绝对路径(段字符限字母/数字/_/-,≤128 字符)`,
                };
              }
            }
            oaBounce = {
              path: bb.path as string,
              callbackPath: bb.callbackPath as string,
            };
          }
          let oaIdentity:
            | {
                url: string;
                labelPath: string;
                displayTemplate?: string;
                avatarPath?: string;
              }
            | undefined;
          if (oa.identity !== undefined) {
            if (!isPlainObject(oa.identity)) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.identity 必须是对象',
              };
            }
            const idn = oa.identity as Record<string, unknown>;
            const idnUrl = parseHostBoundUrl(idn.url, 'identity.url');
            if (!idnUrl.ok) return idnUrl;
            if (
              typeof idn.labelPath !== 'string' ||
              idn.labelPath.length > 128 ||
              !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(idn.labelPath)
            ) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.identity.labelPath 必须是 ≤128 字符的点分路径(段名限字母/数字/_/-,如 "email" / "user.name")',
              };
            }
            let idnTemplate: string | undefined;
            if (idn.displayTemplate !== undefined) {
              if (
                typeof idn.displayTemplate !== 'string' ||
                idn.displayTemplate.length === 0 ||
                idn.displayTemplate.length > GHOST_OAUTH_IDENTITY_TEMPLATE_MAX_CHARS
              ) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.identity.displayTemplate 必须是 1–${GHOST_OAUTH_IDENTITY_TEMPLATE_MAX_CHARS} 字符的字符串`,
                };
              }
              const placeholders = [
                ...idn.displayTemplate.matchAll(GHOST_OAUTH_IDENTITY_TEMPLATE_PLACEHOLDER_RE),
              ];
              if (placeholders.length === 0) {
                return {
                  ok: false,
                  reason:
                    'network.secrets[].oauth.identity.displayTemplate 必须含至少一个 {点分路径} 占位符(如 "{team} · {user}")',
                };
              }
              for (const m of placeholders) {
                const p = m[1] ?? '';
                if (p.length > 128 || !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(p)) {
                  return {
                    ok: false,
                    reason: `network.secrets[].oauth.identity.displayTemplate 占位符 {${p}} 不是合法点分路径(段名限字母/数字/_/-)`,
                  };
                }
              }
              idnTemplate = idn.displayTemplate;
            }
            let idnAvatarPath: string | undefined;
            if (idn.avatarPath !== undefined) {
              if (
                typeof idn.avatarPath !== 'string' ||
                idn.avatarPath.length > 128 ||
                !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(idn.avatarPath)
              ) {
                return {
                  ok: false,
                  reason:
                    'network.secrets[].oauth.identity.avatarPath 必须是 ≤128 字符的点分路径(段名限字母/数字/_/-,如 "data.avatar_thumb")',
                };
              }
              idnAvatarPath = idn.avatarPath;
            }
            oaIdentity = {
              url: idnUrl.url,
              labelPath: idn.labelPath,
              ...(idnTemplate !== undefined ? { displayTemplate: idnTemplate } : {}),
              ...(idnAvatarPath !== undefined ? { avatarPath: idnAvatarPath } : {}),
            };
          }
          oauth = {
            authorizeUrl: authorizeParsed.url,
            tokenUrl: tokenParsed.url,
            ...(deviceAuthorizationUrl !== undefined ? { deviceAuthorizationUrl } : {}),
            ...(oa.clientId !== undefined ? { clientId: oa.clientId as string } : {}),
            ...(oaClientIdAlternatives !== undefined
              ? { clientIdAlternatives: oaClientIdAlternatives }
              : {}),
            ...(oa.clientSecret !== undefined ? { clientSecret: oa.clientSecret as string } : {}),
            ...(oaScopes !== undefined ? { scopes: oaScopes } : {}),
            ...(oa.scopeDelimiter !== undefined
              ? { scopeDelimiter: oa.scopeDelimiter as ',' }
              : {}),
            ...(oa.scopeParam !== undefined
              ? { scopeParam: oa.scopeParam as GhostOauthScopeParam }
              : {}),
            ...(oa.pkce !== undefined ? { pkce: oa.pkce as boolean } : {}),
            ...(oaExtra !== undefined ? { extraAuthorizeParams: oaExtra } : {}),
            ...(oaIdentity !== undefined ? { identity: oaIdentity } : {}),
            ...(oa.redirectPort !== undefined ? { redirectPort: oa.redirectPort as number } : {}),
            ...(oa.tokenBroker !== undefined ? { tokenBroker: oa.tokenBroker as string } : {}),
            ...(oaBounce !== undefined ? { brokerBounce: oaBounce } : {}),
          };
        }
        let exchange: GhostSecretExchangeDecl | undefined;
        if (s.exchange !== undefined) {
          if (!isPlainObject(s.exchange)) {
            return {
              ok: false,
              reason: `network.secrets[${JSON.stringify(s.key)}].exchange 必须是对象`,
            };
          }
          const ex = s.exchange as Record<string, unknown>;
          if (typeof ex.url !== 'string' || ex.url.length === 0 || ex.url.length > 2048) {
            return {
              ok: false,
              reason: 'network.secrets[].exchange.url 必须是 1–2048 字符的字符串',
            };
          }
          let exUrl: URL;
          try {
            exUrl = new URL(ex.url);
          } catch {
            return {
              ok: false,
              reason: 'network.secrets[].exchange.url 不是合法的绝对地址',
            };
          }
          if (
            exUrl.protocol !== 'https:' ||
            exUrl.port !== '' ||
            exUrl.username ||
            exUrl.password
          ) {
            return {
              ok: false,
              reason: 'network.secrets[].exchange.url 仅支持 https 默认端口且不允许内嵌用户名/密码',
            };
          }
          if (!hosts.some((pattern) => ghostNetworkHostMatches(pattern, exUrl.hostname))) {
            return {
              ok: false,
              reason: `network.secrets[].exchange.url 的域名 ${JSON.stringify(exUrl.hostname)} 必须命中 network.hosts 白名单`,
            };
          }
          if (
            typeof ex.bodyFormat !== 'string' ||
            ex.bodyFormat.length === 0 ||
            ex.bodyFormat.length > GHOST_SECRET_EXCHANGE_BODY_MAX_CHARS ||
            ex.bodyFormat.split('{value}').length !== 2
          ) {
            return {
              ok: false,
              reason: `network.secrets[].exchange.bodyFormat 必须是 ≤${GHOST_SECRET_EXCHANGE_BODY_MAX_CHARS} 字符且恰含一个 {value} 占位的字符串`,
            };
          }
          let exContentType: GhostSecretExchangeContentType | undefined;
          if (ex.contentType !== undefined) {
            if (
              typeof ex.contentType !== 'string' ||
              !(GHOST_SECRET_EXCHANGE_CONTENT_TYPES as readonly string[]).includes(ex.contentType)
            ) {
              return {
                ok: false,
                reason: `network.secrets[].exchange.contentType 仅支持 ${GHOST_SECRET_EXCHANGE_CONTENT_TYPES.join(' / ')}`,
              };
            }
            exContentType = ex.contentType as GhostSecretExchangeContentType;
          }
          if (
            typeof ex.tokenPath !== 'string' ||
            ex.tokenPath.length > 128 ||
            !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(ex.tokenPath)
          ) {
            return {
              ok: false,
              reason:
                'network.secrets[].exchange.tokenPath 必须是 ≤128 字符的点分路径(段名限字母/数字/_/-,如 "session" / "data.token")',
            };
          }
          let exTtl: number | undefined;
          if (ex.ttlSeconds !== undefined) {
            if (
              typeof ex.ttlSeconds !== 'number' ||
              !Number.isInteger(ex.ttlSeconds) ||
              ex.ttlSeconds < GHOST_SECRET_EXCHANGE_TTL_MIN_S ||
              ex.ttlSeconds > GHOST_SECRET_EXCHANGE_TTL_MAX_S
            ) {
              return {
                ok: false,
                reason: `network.secrets[].exchange.ttlSeconds 必须是 ${GHOST_SECRET_EXCHANGE_TTL_MIN_S}–${GHOST_SECRET_EXCHANGE_TTL_MAX_S} 的整数(秒)`,
              };
            }
            exTtl = ex.ttlSeconds;
          }
          exchange = {
            url: ex.url,
            bodyFormat: ex.bodyFormat,
            ...(exContentType !== undefined ? { contentType: exContentType } : {}),
            tokenPath: ex.tokenPath,
            ...(exTtl !== undefined ? { ttlSeconds: exTtl } : {}),
          };
        }
        const check = s.check === undefined ? undefined : parseGhostSecretCheck(s.check,
          (host) => hosts.some((pattern) => ghostNetworkHostMatches(pattern, host))
            && injections.some((item) => (item.hosts ?? hosts).some((pattern) => ghostNetworkHostMatches(pattern, host))));
        if (s.check !== undefined && (!check || (source !== undefined && source !== 'user'))) {
          return { ok: false, reason: 'network.secrets[].check requires a user secret, a declared injection host, and a bounded response mapping' };
        }
        secrets.push({
          key: s.key,
          label: s.label,
          ...(source !== undefined ? { source } : {}),
          ...(s.hint !== undefined ? { hint: s.hint as string } : {}),
          ...(s.url !== undefined ? { url: s.url as string } : {}),
          inject: injectParse.inject,
          ...(exchange !== undefined ? { exchange } : {}),
          ...(check ? { check } : {}),
          ...(oauth !== undefined ? { oauth } : {}),
        });
      }
    }
    let connections: GhostConnectionDecl[] | undefined;
    if (n.connections !== undefined) {
      if (
        !Array.isArray(n.connections) ||
        n.connections.length === 0 ||
        n.connections.length > GHOST_NETWORK_MAX_CONNECTION_DECLS
      ) {
        return {
          ok: false,
          reason: `network.connections 必须是 1–${GHOST_NETWORK_MAX_CONNECTION_DECLS} 条的数组`,
        };
      }
      if (raw.settingsHtml === undefined) {
        return {
          ok: false,
          reason:
            '声明了 network.connections 必须同时声明 settingsHtml(连接地址与凭证由意识设置界面收单,没有界面就没人收单)',
        };
      }
      connections = [];
      const seenConnKeys = new Set<string>();
      const secretKeySet = new Set((secrets ?? []).map((s) => s.key));
      for (const c of n.connections) {
        if (!isPlainObject(c)) return { ok: false, reason: 'network.connections 每项必须是对象' };
        if (typeof c.key !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(c.key)) {
          return {
            ok: false,
            reason: 'network.connections[].key 必须是小写字母开头的 1–32 位小写/数字/下划线',
          };
        }
        if (seenConnKeys.has(c.key)) {
          return {
            ok: false,
            reason: `network.connections 含重复 key ${JSON.stringify(c.key)}`,
          };
        }
        if (secretKeySet.has(c.key)) {
          return {
            ok: false,
            reason: `network.connections[].key ${JSON.stringify(c.key)} 与 network.secrets 的 key 撞名(两者共用命名空间)`,
          };
        }
        seenConnKeys.add(c.key);
        if (typeof c.label !== 'string' || c.label.trim().length === 0 || c.label.length > 64) {
          return {
            ok: false,
            reason: 'network.connections[].label 必须是 1–64 字符的非空字符串',
          };
        }
        if (
          c.hint !== undefined &&
          (typeof c.hint !== 'string' || c.hint.trim().length === 0 || c.hint.length > 200)
        ) {
          return {
            ok: false,
            reason: 'network.connections[].hint 必须是 1–200 字符的非空字符串',
          };
        }
        if (!isPlainObject(c.inject)) {
          return {
            ok: false,
            reason: `network.connections[${JSON.stringify(c.key)}].inject 必填(连接凭证要声明注入到哪个请求头)`,
          };
        }
        const cinj = c.inject as Record<string, unknown>;
        if (typeof cinj.header !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(cinj.header)) {
          return {
            ok: false,
            reason: 'network.connections[].inject.header 必须是 1–64 位字母/数字/连字符的头名',
          };
        }
        if (GHOST_NETWORK_FORBIDDEN_INJECT_HEADERS.includes(cinj.header.toLowerCase())) {
          return {
            ok: false,
            reason: `network.connections[].inject.header 不允许使用协议关键头 ${JSON.stringify(cinj.header)}`,
          };
        }
        if (
          typeof cinj.format !== 'string' ||
          cinj.format.length === 0 ||
          cinj.format.length > 200 ||
          cinj.format.split('{value}').length !== 2
        ) {
          return {
            ok: false,
            reason:
              'network.connections[].inject.format 必须是 ≤200 字符且恰含一个 {value} 占位的字符串(如 "Bearer {value}")',
          };
        }
        if (cinj.hosts !== undefined) {
          return {
            ok: false,
            reason:
              'network.connections[].inject.hosts 不允许声明(连接凭证只注入对应连接自身的地址)',
          };
        }
        let connSource: GhostConnectionSource | undefined;
        if (c.source !== undefined) {
          if (
            typeof c.source !== 'string' ||
            !(GHOST_CONNECTION_SOURCES as readonly string[]).includes(c.source)
          ) {
            return {
              ok: false,
              reason: `network.connections[].source 仅支持 ${GHOST_CONNECTION_SOURCES.join(' / ')}(缺省 user)`,
            };
          }
          if (c.source === 'glab-cli') connSource = 'glab-cli';
        }
        if (
          connSource === 'glab-cli' &&
          !(
            (cinj.header === 'PRIVATE-TOKEN' && cinj.format === '{value}') ||
            (cinj.header === 'Authorization' && cinj.format === 'Bearer {value}')
          )
        ) {
          return {
            ok: false,
            reason:
              'network.connections[].source 为 glab-cli 时 inject 必须是 PRIVATE-TOKEN: {value} 或 Authorization: Bearer {value}',
          };
        }
        if (c.maxConnections !== undefined) {
          if (
            typeof c.maxConnections !== 'number' ||
            !Number.isInteger(c.maxConnections) ||
            c.maxConnections < 1 ||
            c.maxConnections > GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL
          ) {
            return {
              ok: false,
              reason: `network.connections[].maxConnections 必须是 1–${GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL} 的整数(缺省 ${GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL})`,
            };
          }
        }
        connections.push({
          key: c.key,
          label: c.label,
          ...(connSource !== undefined ? { source: connSource } : {}),
          ...(c.hint !== undefined ? { hint: c.hint as string } : {}),
          inject: { header: cinj.header, format: cinj.format },
          ...(c.maxConnections !== undefined ? { maxConnections: c.maxConnections as number } : {}),
        });
      }
    }
    network = {
      hosts,
      ...(secrets !== undefined ? { secrets } : {}),
      ...(connections !== undefined ? { connections } : {}),
    };
  }

  let agent: GhostAgentNeeds | undefined;
  if (raw.agent !== undefined) {
    if (!isPlainObject(raw.agent)) {
      return {
        ok: false,
        reason: 'agent 能力详单必须是对象(如 { "background": true })',
      };
    }
    if (!slots.includes('agent')) {
      return {
        ok: false,
        reason: '声明了 agent 能力详单但 slots 未包含 "agent"',
      };
    }
    const agentRaw = raw.agent as Record<string, unknown>;
    if (agentRaw.hostTools !== undefined && (!Array.isArray(agentRaw.hostTools) || agentRaw.hostTools.some(group => typeof group !== 'string'))) {
      return { ok: false, reason: 'agent.hostTools must be a string array' };
    }
    if (agentRaw.background !== undefined && typeof agentRaw.background !== 'boolean') {
      return { ok: false, reason: 'agent.background 必须是布尔值' };
    }
    if (agentRaw.errand !== undefined && typeof agentRaw.errand !== 'boolean') {
      return { ok: false, reason: 'agent.errand 必须是布尔值' };
    }
    if (agentRaw.tasks !== undefined && typeof agentRaw.tasks !== 'boolean') {
      return { ok: false, reason: 'agent.tasks must be boolean' };
    }
    if (agentRaw.hiddenTasks !== undefined && typeof agentRaw.hiddenTasks !== 'boolean') {
      return { ok: false, reason: 'agent.hiddenTasks must be boolean' };
    }
    if (agentRaw.hiddenTasks === true && agentRaw.tasks !== true) {
      return { ok: false, reason: 'agent.hiddenTasks: true 需要同时声明 agent.tasks: true' };
    }
    if (agentRaw.targets !== undefined) {
      if (typeof agentRaw.targets !== 'boolean') return { ok: false, reason: 'agent.targets must be boolean' };
      if (agentRaw.targets === true && agentRaw.tasks !== true) {
        return { ok: false, reason: 'agent.targets: true 需要同时声明 agent.tasks: true' };
      }
    }
    if (agentRaw.delegation !== undefined) {
      if (typeof agentRaw.delegation !== 'boolean') return { ok: false, reason: 'agent.delegation must be boolean' };
      if (agentRaw.delegation === true && (agentRaw.tasks !== true || agentRaw.targets !== true)) {
        return { ok: false, reason: 'agent.delegation requires agent.tasks and agent.targets' };
      }
    }
    if (agentRaw.schedule !== undefined && typeof agentRaw.schedule !== 'boolean') {
      return { ok: false, reason: 'agent.schedule 必须是布尔值' };
    }
    if (agentRaw.observe !== undefined && typeof agentRaw.observe !== 'boolean') {
      return { ok: false, reason: 'agent.observe must be boolean' };
    }
    if (agentRaw.companions !== undefined && typeof agentRaw.companions !== 'boolean') return { ok: false, reason: 'agent.companions must be boolean' };
    if (agentRaw.modelPreferences !== undefined && typeof agentRaw.modelPreferences !== 'boolean') return { ok: false, reason: 'agent.modelPreferences must be boolean' };
    if (agentRaw.checks !== undefined && typeof agentRaw.checks !== 'boolean') return { ok: false, reason: 'agent.checks must be boolean' };
    if (agentRaw.checkSources !== undefined &&
        (agentRaw.checks !== true || !Array.isArray(agentRaw.checkSources) || agentRaw.checkSources.length < 1 || agentRaw.checkSources.length > 16 ||
         !agentRaw.checkSources.every((v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(v)) ||
         new Set(agentRaw.checkSources).size !== agentRaw.checkSources.length))
      return { ok: false, reason: 'agent.checkSources requires checks and 1–16 unique source names' };
    if (agentRaw.background !== true && agentRaw.errand !== true && agentRaw.schedule !== true && agentRaw.tasks !== true && agentRaw.observe !== true && agentRaw.companions !== true && agentRaw.modelPreferences !== true && agentRaw.checks !== true && Object.keys(unknownDeclarationFields(agentRaw, ['background', 'errand', 'schedule', 'tasks', 'hiddenTasks', 'targets', 'delegation', 'observe', 'companions', 'modelPreferences', 'checks', 'checkSources'])).length === 0) {
      return {
        ok: false,
        reason:
          'agent 能力详单只有 background: true / errand: true / schedule: true / tasks: true / observe: true / companions: true / modelPreferences: true / checks: true 八项加档;仅需用户点击触发时请省略 agent 字段',
      };
    }
    agent = {
      ...unknownDeclarationFields(agentRaw, ['background', 'errand', 'schedule', 'tasks', 'hiddenTasks', 'targets', 'delegation', 'observe', 'companions', 'modelPreferences', 'checks', 'checkSources']),
      ...(agentRaw.background === true ? { background: true } : {}),
      ...(agentRaw.errand === true ? { errand: true } : {}),
      ...(agentRaw.tasks === true ? { tasks: true } : {}),
      ...(agentRaw.tasks === true && agentRaw.targets === true ? { targets: true } : {}),
      ...(agentRaw.tasks === true && agentRaw.targets === true && agentRaw.delegation === true ? { delegation: true } : {}),
      ...(agentRaw.tasks === true && agentRaw.hiddenTasks === true ? { hiddenTasks: true } : {}),
      ...(agentRaw.schedule === true ? { schedule: true } : {}),
      ...(agentRaw.observe === true ? { observe: true } : {}),
      ...(agentRaw.companions === true ? { companions: true } : {}),
      ...(agentRaw.modelPreferences === true ? { modelPreferences: true } : {}),
      ...(agentRaw.checks === true ? { checks: true } : {}),
      ...(agentRaw.checks === true && Array.isArray(agentRaw.checkSources) ? { checkSources: agentRaw.checkSources as string[] } : {}),
    };
  }

  let node: GhostNodeNeeds | undefined;
  if (raw.node !== undefined) {
    if (!isPlainObject(raw.node)) {
      return { ok: false, reason: 'node 能力详单必须是对象' };
    }
    if (!slots.includes('node')) {
      return {
        ok: false,
        reason: '声明了 node 能力详单但 slots 未包含 "node"',
      };
    }
    const nodeRaw = raw.node as Record<string, unknown>;
    if (!isSafeGhostRelativePath(nodeRaw.entry)) {
      return { ok: false, reason: 'node.entry 必须是安装目录内的安全相对路径' };
    }
    if (!/\.(?:c?js)$/.test(nodeRaw.entry)) {
      return {
        ok: false,
        reason: 'node.entry 必须是 CommonJS .js / .cjs 文件',
      };
    }
    if (nodeRaw.entry.toLowerCase() === (raw.entry as string).toLowerCase()) {
      return {
        ok: false,
        reason: 'node.entry 不能与浏览器沙箱 entry 使用同一个文件',
      };
    }
    if (
      typeof nodeRaw.protocol !== 'string' ||
      !(GHOST_NODE_PROTOCOLS as readonly string[]).includes(nodeRaw.protocol)
    ) {
      return {
        ok: false,
        reason: `node.protocol 必须是 ${GHOST_NODE_PROTOCOLS.join(' / ')}`,
      };
    }
    if (
      nodeRaw.lifecycle !== undefined &&
      (typeof nodeRaw.lifecycle !== 'string' ||
        !(GHOST_NODE_LIFECYCLES as readonly string[]).includes(nodeRaw.lifecycle))
    ) {
      return {
        ok: false,
        reason: `node.lifecycle 必须是 ${GHOST_NODE_LIFECYCLES.join(' / ')}`,
      };
    }
    if (
      nodeRaw.idleTimeoutSeconds !== undefined &&
      (typeof nodeRaw.idleTimeoutSeconds !== 'number' ||
        !Number.isInteger(nodeRaw.idleTimeoutSeconds) ||
        nodeRaw.idleTimeoutSeconds < 30 ||
        nodeRaw.idleTimeoutSeconds > 3600)
    ) {
      return {
        ok: false,
        reason: 'node.idleTimeoutSeconds 必须是 30–3600 的整数',
      };
    }
    if (nodeRaw.lifecycle === 'resident' && nodeRaw.idleTimeoutSeconds !== undefined) {
      return {
        ok: false,
        reason: 'node.lifecycle 为 resident 时不能再声明 idleTimeoutSeconds',
      };
    }
    let nodeEntries: string[] | undefined;
    if (nodeRaw.entries !== undefined) {
      if (!Array.isArray(nodeRaw.entries) || nodeRaw.entries.length === 0) {
        return {
          ok: false,
          reason: 'node.entries 必须是非空数组(额外工作进程入口清单)',
        };
      }
      if (nodeRaw.entries.length > GHOST_NODE_MAX_EXTRA_ENTRIES) {
        return {
          ok: false,
          reason: `node.entries 最多 ${GHOST_NODE_MAX_EXTRA_ENTRIES} 条`,
        };
      }
      const seen = new Set<string>();
      for (const extra of nodeRaw.entries) {
        if (!isSafeGhostRelativePath(extra)) {
          return {
            ok: false,
            reason: 'node.entries 每项必须是安装目录内的安全相对路径',
          };
        }
        if (!/\.(?:c?js)$/.test(extra)) {
          return {
            ok: false,
            reason: 'node.entries 每项必须是 CommonJS .js / .cjs 文件',
          };
        }
        const extraFold = extra.toLowerCase();
        if (extraFold === (raw.entry as string).toLowerCase()) {
          return { ok: false, reason: 'node.entries 不能包含浏览器沙箱 entry' };
        }
        if (extraFold === nodeRaw.entry.toLowerCase()) {
          return {
            ok: false,
            reason: 'node.entries 不能重复主入口 node.entry',
          };
        }
        if (seen.has(extraFold)) {
          return {
            ok: false,
            reason: `node.entries 含重复入口 ${JSON.stringify(extra)}`,
          };
        }
        seen.add(extraFold);
      }
      nodeEntries = nodeRaw.entries as string[];
    }
    if (nodeRaw.childSpawn !== undefined && typeof nodeRaw.childSpawn !== 'boolean') {
      return { ok: false, reason: 'node.childSpawn 必须是布尔值' };
    }
    if (nodeRaw.inheritEnv !== undefined && typeof nodeRaw.inheritEnv !== 'boolean') {
      return { ok: false, reason: 'node.inheritEnv 必须是布尔值' };
    }
    let nodeSecretBindings: GhostNodeSecretBinding[] | undefined;
    if (nodeRaw.secretBindings !== undefined) {
      if (
        !Array.isArray(nodeRaw.secretBindings) ||
        nodeRaw.secretBindings.length === 0 ||
        nodeRaw.secretBindings.length > GHOST_NODE_MAX_SECRET_BINDINGS
      ) {
        return {
          ok: false,
          reason: `node.secretBindings 必须是 1–${GHOST_NODE_MAX_SECRET_BINDINGS} 条的数组`,
        };
      }
      if (raw.settingsHtml === undefined) {
        return {
          ok: false,
          reason: 'node.secretBindings 需要 settingsHtml 收集凭证',
        };
      }
      nodeSecretBindings = [];
      const seenSecretKeys = new Set<string>();
      for (const bindingRaw of nodeRaw.secretBindings) {
        if (!isPlainObject(bindingRaw)) {
          return { ok: false, reason: 'node.secretBindings 每项必须是对象' };
        }
        const binding = bindingRaw as Record<string, unknown>;
        if (typeof binding.key !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(binding.key)) {
          return {
            ok: false,
            reason: 'node.secretBindings[].key 必须是小写字母开头的 1–32 位小写/数字/下划线',
          };
        }
        if (seenSecretKeys.has(binding.key)) {
          return {
            ok: false,
            reason: `node.secretBindings 含重复 key ${JSON.stringify(binding.key)}`,
          };
        }
        seenSecretKeys.add(binding.key);
        if (
          typeof binding.label !== 'string' ||
          binding.label.trim().length === 0 ||
          binding.label.length > 64
        ) {
          return {
            ok: false,
            reason: 'node.secretBindings[].label 必须是 1–64 字符的非空字符串',
          };
        }
        if (
          !Array.isArray(binding.methods) ||
          binding.methods.length === 0 ||
          binding.methods.length > GHOST_NODE_MAX_SECRET_METHODS
        ) {
          return {
            ok: false,
            reason: `node.secretBindings[].methods 必须是 1–${GHOST_NODE_MAX_SECRET_METHODS} 条的数组`,
          };
        }
        const methods: string[] = [];
        for (const method of binding.methods) {
          if (typeof method !== 'string' || !/^[A-Za-z0-9_./:-]{1,128}$/.test(method)) {
            return {
              ok: false,
              reason: 'node.secretBindings[].methods 每项必须是 1–128 位安全方法名',
            };
          }
          if (nodeRaw.protocol === 'mcp-stdio' && isGhostNodeMcpReservedMethod(method)) {
            return {
              ok: false,
              reason: `node.secretBindings[].methods 不能绑定宿主保留的 MCP 方法 ${JSON.stringify(method)}`,
            };
          }
          if (methods.includes(method)) {
            return {
              ok: false,
              reason: `node.secretBindings[].methods 含重复方法 ${JSON.stringify(method)}`,
            };
          }
          methods.push(method);
        }
        let bindingEntry: string | undefined;
        if (binding.entry !== undefined) {
          if (
            typeof binding.entry !== 'string' ||
            (binding.entry !== nodeRaw.entry && !(nodeEntries ?? []).includes(binding.entry))
          ) {
            return {
              ok: false,
              reason: 'node.secretBindings[].entry 必须逐字命中 node.entry 或 node.entries',
            };
          }
          bindingEntry = binding.entry;
        }
        if (
          binding.hint !== undefined &&
          (typeof binding.hint !== 'string' ||
            binding.hint.trim().length === 0 ||
            binding.hint.length > 200)
        ) {
          return {
            ok: false,
            reason: 'node.secretBindings[].hint 必须是 1–200 字符的非空字符串',
          };
        }
        if (binding.url !== undefined) {
          if (
            typeof binding.url !== 'string' ||
            binding.url.length === 0 ||
            binding.url.length > 200
          ) {
            return {
              ok: false,
              reason: 'node.secretBindings[].url 必须是 1–200 字符的字符串',
            };
          }
          let parsed: URL;
          try {
            parsed = new URL(binding.url);
          } catch {
            return {
              ok: false,
              reason: 'node.secretBindings[].url 不是合法的绝对地址',
            };
          }
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
            return {
              ok: false,
              reason: 'node.secretBindings[].url 仅支持 https 且不允许内嵌用户名/密码',
            };
          }
        }
        if (binding.oauthSecret !== undefined &&
          (typeof binding.oauthSecret !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(binding.oauthSecret))) {
          return { ok: false, reason: 'node.secretBindings[].oauthSecret 必须是本插件 OAuth 凭证键' };
        }
        nodeSecretBindings.push({
          ...unknownDeclarationFields(binding, ['key', 'label', 'methods', 'entry', 'hint', 'url', 'oauthSecret']),
          ...(binding.oauthSecret !== undefined ? { oauthSecret: binding.oauthSecret as string } : {}),
          key: binding.key,
          label: binding.label,
          methods,
          ...(bindingEntry !== undefined ? { entry: bindingEntry } : {}),
          ...(binding.hint !== undefined ? { hint: binding.hint as string } : {}),
          ...(binding.url !== undefined ? { url: binding.url as string } : {}),
        });
      }
    }
    node = {
      ...unknownDeclarationFields(nodeRaw, ['entry', 'protocol', 'lifecycle', 'idleTimeoutSeconds', 'entries', 'childSpawn', 'inheritEnv', 'secretBindings']),
      entry: nodeRaw.entry,
      protocol: nodeRaw.protocol as GhostNodeProtocol,
      ...(nodeRaw.lifecycle !== undefined
        ? { lifecycle: nodeRaw.lifecycle as GhostNodeLifecycle }
        : {}),
      ...(nodeRaw.idleTimeoutSeconds !== undefined
        ? { idleTimeoutSeconds: nodeRaw.idleTimeoutSeconds }
        : {}),
      ...(nodeEntries !== undefined ? { entries: nodeEntries } : {}),
      ...(nodeRaw.childSpawn !== undefined ? { childSpawn: nodeRaw.childSpawn } : {}),
      ...(nodeRaw.inheritEnv !== undefined ? { inheritEnv: nodeRaw.inheritEnv } : {}),
      ...(nodeSecretBindings !== undefined ? { secretBindings: nodeSecretBindings } : {}),
    };
  }
  if (slots.includes('node') && node === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "node" 但缺少 node 工作进程详单',
    };
  }
  if (slots.includes('live-screen') && node === undefined) {
    return { ok: false, reason: 'liveScreen: true 需要同时声明 node 工作进程' };
  }
  let harnesses: GhostHarnessDecl[] | undefined;
  if (prepared.schemaVersion === 3 && raw.harnesses !== undefined) {
    const parsed = parseGhostHarnesses(raw.harnesses, node, preserveHistoricalParameterSize);
    if (parsed.ok) harnesses = parsed.harnesses;
    else if (!preserveHistoricalParameterSize) return { ok: false, reason: parsed.reason };
  }
  let fileOpener: GhostFileOpenerDecl | undefined;
  if (prepared.schemaVersion === 3 && raw.fileOpener !== undefined) {
    const parsed = parseGhostFileOpener(raw.fileOpener, node);
    if (parsed.ok) fileOpener = parsed.fileOpener;
    else if (!preserveHistoricalParameterSize) return { ok: false, reason: parsed.reason };
  }
  if (node?.secretBindings) {
    for (const binding of node.secretBindings) {
      if (network?.secrets?.some((secret) => secret.key === binding.key)) {
        return {
          ok: false,
          reason: `network.secrets 的 key ${JSON.stringify(binding.key)} 与 node.secretBindings 撞名`,
        };
      }
      if (network?.connections?.some((connection) => connection.key === binding.key)) {
        return {
          ok: false,
          reason: `network.connections[].key ${JSON.stringify(binding.key)} 与 node.secretBindings 的 key 撞名(两者共用命名空间)`,
        };
      }
    }
  }

  let preview: GhostPreviewNeeds | undefined;
  if (raw.preview !== undefined) {
    if (!isPlainObject(raw.preview)) {
      return {
        ok: false,
        reason: 'preview 详单必须是对象(如 { "hosts": ["*.example.com"] })',
      };
    }
    if (!slots.includes('preview')) {
      return {
        ok: false,
        reason: '声明了 preview 详单但 slots 未包含 "preview"',
      };
    }
    const previewRaw = raw.preview as Record<string, unknown>;
    if (!Array.isArray(previewRaw.hosts) || previewRaw.hosts.length === 0) {
      return {
        ok: false,
        reason: 'preview.hosts 必须是非空数组(可打开预览的域名白名单)',
      };
    }
    if (previewRaw.hosts.length > GHOST_PREVIEW_MAX_HOSTS) {
      return {
        ok: false,
        reason: `preview.hosts 最多 ${GHOST_PREVIEW_MAX_HOSTS} 条`,
      };
    }
    const seenPreviewHosts = new Set<string>();
    for (const host of previewRaw.hosts) {
      if (
        (!isValidGhostNetworkHostPattern(host) || (typeof host === 'string' && host.includes('://'))) &&
        !(typeof host === 'string' && GHOST_PREVIEW_LOOPBACK_HOSTS.has(host))
      ) {
        return {
          ok: false,
          reason: `preview.hosts 含不合法域名模式 ${JSON.stringify(host)}`,
        };
      }
      if (seenPreviewHosts.has(host)) {
        return {
          ok: false,
          reason: `preview.hosts 含重复域名 ${JSON.stringify(host)}`,
        };
      }
      seenPreviewHosts.add(host);
    }
    preview = { ...unknownDeclarationFields(previewRaw, ['hosts']), hosts: previewRaw.hosts as string[] };
  }
  if (slots.includes('preview') && preview === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "preview" 但缺少 preview 详单(hosts 域名白名单必填)',
    };
  }

  let skill: GhostSkillNeeds | undefined;
  if (raw.skill !== undefined) {
    if (!isPlainObject(raw.skill)) {
      return {
        ok: false,
        reason:
          'skill 详单必须是对象(如 { "items": [{ "dir": "skills/foo", "name": "foo", "description": "..." }] })',
      };
    }
    if (!slots.includes('skill')) {
      return { ok: false, reason: '声明了 skill 详单但 slots 未包含 "skill"' };
    }
    const skillRaw = raw.skill as Record<string, unknown>;
    if (!Array.isArray(skillRaw.items) || skillRaw.items.length === 0) {
      return {
        ok: false,
        reason: 'skill.items 必须是非空数组(随包捆绑的技能清单)',
      };
    }
    if (skillRaw.items.length > GHOST_SKILL_MAX_ITEMS) {
      return {
        ok: false,
        reason: `skill.items 最多 ${GHOST_SKILL_MAX_ITEMS} 条`,
      };
    }
    const skillItems: GhostSkillItem[] = [];
    const seenSkillNames = new Set<string>();
    const seenSkillDirs = new Set<string>();
    for (const item of skillRaw.items) {
      if (!isPlainObject(item)) {
        return {
          ok: false,
          reason: 'skill.items 每项必须是对象({ dir, name, description })',
        };
      }
      const itemRaw = item as Record<string, unknown>;
      if (!isSafeGhostRelativePath(itemRaw.dir)) {
        return {
          ok: false,
          reason: `skill.items[].dir 必须是包内安全相对路径(如 "skills/foo"),得到 ${JSON.stringify(itemRaw.dir)}`,
        };
      }
      if (
        typeof itemRaw.name !== 'string' ||
        itemRaw.name.length > GHOST_SKILL_NAME_MAX_CHARS ||
        !GHOST_SKILL_NAME_RE.test(itemRaw.name)
      ) {
        return {
          ok: false,
          reason: `skill.items[].name 必须是小写字母/数字加单连字符分段(禁首尾/连续连字符)、长度 1–${GHOST_SKILL_NAME_MAX_CHARS},得到 ${JSON.stringify(itemRaw.name)}`,
        };
      }
      if (
        typeof itemRaw.description !== 'string' ||
        itemRaw.description.trim().length === 0 ||
        itemRaw.description.length > 1024
      ) {
        return {
          ok: false,
          reason: 'skill.items[].description 必须是 1–1024 字符的非空字符串',
        };
      }
      const nameFold = itemRaw.name.toLowerCase();
      if (seenSkillNames.has(nameFold)) {
        return {
          ok: false,
          reason: `skill.items 含重复 name ${JSON.stringify(itemRaw.name)}`,
        };
      }
      seenSkillNames.add(nameFold);
      const dirFold = itemRaw.dir.toLowerCase();
      if (seenSkillDirs.has(dirFold)) {
        return {
          ok: false,
          reason: `skill.items 含重复 dir ${JSON.stringify(itemRaw.dir)}`,
        };
      }
      seenSkillDirs.add(dirFold);
      skillItems.push({ ...unknownDeclarationFields(itemRaw, ['dir', 'name', 'description']),
        dir: itemRaw.dir,
        name: itemRaw.name,
        description: itemRaw.description,
      });
    }
    skill = { ...unknownDeclarationFields(skillRaw, ['items']), items: skillItems };
  }
  if (slots.includes('skill') && skill === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "skill" 但缺少 skill 详单(items 技能清单必填)',
    };
  }

  let manual: GhostManualNeeds | undefined;
  if (raw.manual !== undefined) {
    if (!isPlainObject(raw.manual)) {
      return {
        ok: false,
        reason:
          'manual 必须是对象(如 { "items": [{ "dir": "manual/getting-started", "name": "getting-started", "description": "..." }] })',
      };
    }
    const manualRaw = raw.manual as Record<string, unknown>;
    if (!Array.isArray(manualRaw.items) || manualRaw.items.length === 0) {
      return { ok: false, reason: 'manual.items 必须是非空数组(随包手册索引)' };
    }
    if (manualRaw.items.length > GHOST_MANUAL_MAX_ITEMS) {
      return {
        ok: false,
        reason: `manual.items 最多 ${GHOST_MANUAL_MAX_ITEMS} 条`,
      };
    }
    const manualItems: GhostManualItem[] = [];
    const seenManualNames = new Set<string>();
    const seenManualDirs = new Set<string>();
    for (const item of manualRaw.items) {
      if (!isPlainObject(item)) {
        return {
          ok: false,
          reason: 'manual.items 每项必须是对象({ dir, name, description })',
        };
      }
      const itemRaw = item as Record<string, unknown>;
      if (!isSafeGhostRelativePath(itemRaw.dir)) {
        return {
          ok: false,
          reason: `manual.items[].dir 必须是包内安全相对路径(如 "manual/getting-started"),得到 ${JSON.stringify(itemRaw.dir)}`,
        };
      }
      const dirFold = itemRaw.dir.toLowerCase();
      if (declaredFilePathFolds.some((path) => pathsConflict(dirFold, path))) {
        return {
          ok: false,
          reason: `manual.items[].dir ${JSON.stringify(itemRaw.dir)} 与插件声明文件路径大小写折叠后冲突`,
        };
      }
      if (
        typeof itemRaw.name !== 'string' ||
        itemRaw.name.length > GHOST_SKILL_NAME_MAX_CHARS ||
        !GHOST_SKILL_NAME_RE.test(itemRaw.name)
      ) {
        return {
          ok: false,
          reason: `manual.items[].name 必须是小写字母/数字加单连字符分段(禁首尾/连续连字符)、长度 1–${GHOST_SKILL_NAME_MAX_CHARS},得到 ${JSON.stringify(itemRaw.name)}`,
        };
      }
      if (
        typeof itemRaw.description !== 'string' ||
        itemRaw.description.trim().length === 0 ||
        itemRaw.description.length > GHOST_MANUAL_DESCRIPTION_MAX_CHARS
      ) {
        return {
          ok: false,
          reason: `manual.items[].description 必须是 1–${GHOST_MANUAL_DESCRIPTION_MAX_CHARS} 字符的非空字符串`,
        };
      }
      const nameFold = itemRaw.name.toLowerCase();
      if (seenManualNames.has(nameFold)) {
        return {
          ok: false,
          reason: `manual.items 含重复 name ${JSON.stringify(itemRaw.name)}`,
        };
      }
      seenManualNames.add(nameFold);
      if (seenManualDirs.has(dirFold)) {
        return {
          ok: false,
          reason: `manual.items 含重复 dir ${JSON.stringify(itemRaw.dir)}`,
        };
      }
      seenManualDirs.add(dirFold);
      manualItems.push({ ...unknownDeclarationFields(itemRaw, ['dir', 'name', 'description']),
        dir: itemRaw.dir,
        name: itemRaw.name,
        description: itemRaw.description,
      });
    }
    manual = { ...unknownDeclarationFields(manualRaw, ['items']), items: manualItems };
  }

  let setup: GhostSetupDecl | undefined;
  if (raw.setup !== undefined) {
    if (!isPlainObject(raw.setup)) {
      return {
        ok: false,
        reason: 'setup 必须是对象(如 { "requires": [{ "anyOf": ["secret:api_key"] }] })',
      };
    }
    const setupRaw = raw.setup as Record<string, unknown>;
    if (
      !Array.isArray(setupRaw.requires) ||
      setupRaw.requires.length > GHOST_SETUP_MAX_GROUPS
    ) {
      return {
        ok: false,
        reason: `setup.requires 必须是 0–${GHOST_SETUP_MAX_GROUPS} 组的数组(空数组 = 显式声明无使用前置需求)`,
      };
    }
    const secretByKey = new Map<
      string,
      { hostDerivedSource: 'login-email' | 'gh-cli' | 'oidc-token' | null }
    >([
      ...(network?.secrets ?? []).map(
        (secret) =>
          [
            secret.key,
            {
              hostDerivedSource:
                secret.source === 'login-email' ||
                secret.source === 'gh-cli' ||
                secret.source === 'oidc-token'
                  ? secret.source
                  : null,
            },
          ] as const,
      ),
      ...(node?.secretBindings ?? []).filter((secret) => !secret.oauthSecret).map(
        (secret) => [secret.key, { hostDerivedSource: null }] as const,
      ),
    ]);
    const connectionByKey = new Map(
      (network?.connections ?? []).map((connection) => [connection.key, connection] as const),
    );
    const groups: GhostSetupGroup[] = [];
    for (const group of setupRaw.requires) {
      if (
        !isPlainObject(group) ||
        !Array.isArray(group.anyOf) ||
        group.anyOf.length === 0 ||
        group.anyOf.length > GHOST_SETUP_MAX_ITEMS_PER_GROUP
      ) {
        return {
          ok: false,
          reason: `setup.requires 每组必须是 { "anyOf": [...] } 且组内 1–${GHOST_SETUP_MAX_ITEMS_PER_GROUP} 条`,
        };
      }
      const items: GhostSetupRequirement[] = [];
      const seenRefs = new Set<string>();
      for (const requirement of group.anyOf) {
        let item: GhostSetupRequirement;
        if (typeof requirement === 'string') {
          const match = /^(secret|connection):(.+)$/.exec(requirement);
          if (!match) {
            return {
              ok: false,
              reason: `setup 条目 ${JSON.stringify(requirement)} 形态不对(字符串条目须为 "secret:<key>" 或 "connection:<key>";kv 用对象 { "kv": "<key>", "label": "..." })`,
            };
          }
          const [, kind, key] = match;
          if (kind === 'secret') {
            const declaration = secretByKey.get(key);
            if (!declaration) {
              return {
                ok: false,
                reason: `setup 引用了未声明的凭证 ${JSON.stringify(key)}(必须逐字取自 network.secrets[].key 或 node.secretBindings[].key)`,
              };
            }
            if (declaration.hostDerivedSource) {
              return {
                ok: false,
                reason: `setup 不允许引用 ${declaration.hostDerivedSource} 源凭证 ${JSON.stringify(key)}(Host 派生身份没有用户配置动作可引导)`,
              };
            }
            item = { kind: 'secret', key };
          } else {
            const connDecl = connectionByKey.get(key);
            if (!connDecl) {
              return {
                ok: false,
                reason: `setup 引用了未声明的连接 ${JSON.stringify(key)}(必须逐字取自 network.connections[].key)`,
              };
            }
            if (connDecl.source === 'glab-cli') {
              return {
                ok: false,
                reason: `setup 不允许引用 glab-cli 源连接 ${JSON.stringify(key)}(优先复用本机 glab 登录时没有同步前置动作可拦)`,
              };
            }
            item = { kind: 'connection', key };
          }
        } else if (isPlainObject(requirement)) {
          if (
            typeof requirement.kv === 'string' &&
            isGhostManifestReservedRecordKey(requirement.kv)
          ) {
            return {
              ok: false,
              reason: `setup kv 条目的 kv 不允许使用对象保留键名 ${JSON.stringify(requirement.kv)}`,
            };
          }
          if (
            typeof requirement.kv !== 'string' ||
            !GHOST_SETUP_KV_KEY_RE.test(requirement.kv)
          ) {
            return {
              ok: false,
              reason: 'setup kv 条目的 kv 必须是 1–64 位字母/数字/下划线/点/连字符的键名',
            };
          }
          if (
            typeof requirement.label !== 'string' ||
            requirement.label.trim().length === 0 ||
            requirement.label.length > 64
          ) {
            return {
              ok: false,
              reason: 'setup kv 条目必须带 1–64 字符的 label(kv 键名宿主无先验,弹窗要有名字可展示)',
            };
          }
          if (raw.settingsHtml === undefined) {
            return {
              ok: false,
              reason:
                'setup 引用了 kv 参数但没有 settingsHtml——参数由意识设置界面收单,没有界面就没人填',
            };
          }
          item = { kind: 'kv', key: requirement.kv, label: requirement.label };
        } else {
          return {
            ok: false,
            reason: 'setup.requires[].anyOf 每条必须是字符串引用或 { "kv", "label" } 对象',
          };
        }
        const ref = `${item.kind}:${item.key}`;
        if (seenRefs.has(ref)) {
          return { ok: false, reason: `setup 同组内含重复条目 ${JSON.stringify(ref)}` };
        }
        seenRefs.add(ref);
        items.push(item);
      }
      groups.push({ anyOf: items });
    }
    setup = { requires: groups };
  }

  if (raw.command !== undefined) {
    if (
      typeof raw.command !== 'string' ||
      raw.command.length === 0 ||
      raw.command.length > 32 ||
      /[\s/]/.test(raw.command)
    ) {
      return {
        ok: false,
        reason: 'command 必须是 1–32 字符、不含空白与 "/" 的字符串',
      };
    }
    if (tools === undefined) {
      return {
        ok: false,
        reason: '声明了 command 但没有 tools——没有工具的指令无事可做',
      };
    }
  }

  let keywords: string[] | undefined;
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || raw.keywords.length === 0 || raw.keywords.length > 8) {
      return { ok: false, reason: 'keywords 必须是 1–8 项的数组' };
    }
    if (tools === undefined) {
      return {
        ok: false,
        reason: '声明了 keywords 但没有 tools——没有工具的触发词无事可做',
      };
    }
    const seen = new Set<string>();
    keywords = [];
    for (const k of raw.keywords) {
      if (typeof k !== 'string') return { ok: false, reason: 'keywords 每项必须是字符串' };
      const word = k.trim();
      if (word.length < 2 || word.length > 24) {
        return {
          ok: false,
          reason: `keywords 每项须为 2–24 字符(单字词命中面失控):${JSON.stringify(k)}`,
        };
      }
      const fold = word.toLowerCase();
      if (seen.has(fold)) continue;
      seen.add(fold);
      keywords.push(word);
    }
  }

  if (raw.mcpApps !== undefined && raw.schemaVersion !== 3) return { ok: false, reason: 'mcpApps requires schemaVersion 3' };
  const parsedMcpApps = raw.mcpApps === undefined ? undefined : parseGhostMcpApps(raw.mcpApps, tools ?? [], network?.hosts ?? [], isSafeGhostRelativePath);
  if (parsedMcpApps === null) return { ok: false, reason: ghostMcpAppsValidationError(raw.mcpApps) };
  const mcpApps = parsedMcpApps;
  return {
    ok: true,
    manifest: {
      ...prepared.unknownV3Fields,
      ...(mcpApps !== undefined ? { mcpApps } : {}),
      schemaVersion: prepared.schemaVersion,
      id: raw.id,
      name: raw.name,
      version: raw.version,
      ...(raw.releaseNotes !== undefined ? { releaseNotes: raw.releaseNotes as string } : {}),
      ...(raw.minCindyVersion !== undefined
        ? { minCindyVersion: raw.minCindyVersion as string }
        : {}),
      kind: 'chip',
      ...(raw.author !== undefined ? { author: raw.author as string } : {}),
      ...(locales !== undefined ? { locales } : {}),
      ...(raw.description !== undefined ? { description: raw.description as string } : {}),
      ...(raw.whenToUse !== undefined ? { whenToUse: raw.whenToUse as string } : {}),
      ...(readme !== undefined ? { readme } : {}),
      ...(raw.icon !== undefined ? { icon: raw.icon as string } : {}),
      entry: raw.entry,
      ...(raw.launch !== undefined ? { launch: raw.launch as GhostLaunchMode } : {}),
      ...(agent !== undefined || prepared.v3BaseAgent
        ? { agent: agent ?? {} }
        : {}),
      ...(node !== undefined ? { node } : {}),
      ...(raw.settingsHtml !== undefined ? { settingsHtml: raw.settingsHtml as string } : {}),
      ...(raw.mobile !== undefined ? { mobile: raw.mobile as GhostManifest['mobile'] } : {}),
      ...(raw.settingsHeight !== undefined ? { settingsHeight: raw.settingsHeight as number } : {}),
      ...(raw.showTaskPreferences !== undefined
        ? { showTaskPreferences: raw.showTaskPreferences as boolean }
        : {}),
      ...(raw.githubRelease !== undefined ? { githubRelease: raw.githubRelease } : {}),
      ...(raw.imEntrance !== undefined ? { imEntrance: raw.imEntrance as boolean } : {}),
      ...(imEntranceMetadata ? { imEntranceMetadata } : {}),
      ...(prepared.schemaVersion === 2 ? { slots } : {}),
      ...(card !== undefined
        || prepared.v3BaseCard
        || (prepared.schemaVersion === 3 && slots.includes('card'))
        ? { card: card ?? {} }
        : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(prepared.schemaVersion === 3 && raw.agentSettings !== undefined
        ? { agentSettings: parseGhostAgentSettings(raw.agentSettings, tools) }
        : {}),
      ...(raw.mail === true ? { mail: true as const } : {}),
      ...(reader ? { mailReader: { ...reader, tool: reader.tool as string, hosts: [...new Set(reader.hosts as string[])] } } : {}),
      ...(cindy !== undefined ? { cindy } : {}),
      ...(subscribe !== undefined ? { subscribe } : {}),
      ...(routineEvents !== undefined ? { routineEvents } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
      ...(fileOpener !== undefined ? { fileOpener } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(raw.command !== undefined ? { command: raw.command as string } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
      ...(panel !== undefined ? { panel } : {}),
      ...(mainView !== undefined ? { mainView } : {}),
      ...(taskView !== undefined ? { taskView } : {}),
      ...(preview !== undefined ? { preview } : {}),
      ...(skill !== undefined ? { skill } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('notify') ? { notify: true as const } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('badge') ? { badge: true as const } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('confirm') ? { confirm: true as const } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('form') ? { form: true as const } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('fs') ? { fs: true as const } : {}),
      ...(slots.includes('device-sync') ? { deviceSync: true as const } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('library')
        ? { library: true as const }
        : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('session-context')
        ? { sessionContext: true as const }
        : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('pick') ? { pick: true as const } : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('workspace')
        ? { workspace: true as const }
        : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('ios-simulator')
        ? { iosSimulator: true as const }
        : {}),
      ...(prepared.schemaVersion === 3 && slots.includes('live-screen')
        ? { liveScreen: true as const }
        : {}),
      ...(manual !== undefined ? { manual } : {}),
      ...(setup !== undefined ? { setup } : {}),
    },
  };
}
