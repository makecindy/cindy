export const SETUP_SNAPSHOT_CHANNEL = 'maker:setup-snapshot';
export const SETUP_SNAPSHOT_VERSION = 1;
export const SETUP_SNAPSHOT_TIMEOUT_MS = 60_000;
export const SETUP_SNAPSHOT_MAX_BYTES = 1_500_000;

export const SETUP_SNAPSHOT_LIMITS = {
  settingsGroups: 64,
  settingsGroupBytes: 64 * 1024,
  rendererPrefs: 128,
  rendererPrefBytes: 64 * 1024,
  plugins: 300,
  pluginSources: 32,
  skills: 500,
  mcpServers: 100,
  providers: 64,
  providerBytes: 128 * 1024,
  builtinTools: 64,
  hints: 64,
  sshHosts: 200,
} as const;

export type SetupSnapshotRequest = { action: 'caps' } | { action: 'snapshot' };

export interface SetupSnapshotCaps {
  setupSnapshot: number;
}

export interface SetupSnapshotSettingsGroup {
  id: string;
  values: Record<string, unknown>;
}

export type SetupSnapshotPluginSource =
  | 'market'
  | 'custom-market'
  | 'default-install'
  | 'manual'
  | 'builtin';

export interface SetupSnapshotPlugin {
  ghostId: string;
  name: string;
  version: string;
  namespace: string | null;
  pluginId: string | null;
  source: SetupSnapshotPluginSource;
  marketName: string | null;
  enabled: boolean;
  setupReady: boolean | null;
  hasUserSecrets?: boolean;
}

export interface SetupSnapshotMarketSource {
  name: string;
  url: string;
  ref: string | null;
  sparsePaths: string[];
}

export type SetupSnapshotSkillOrigin = 'installed' | 'published' | 'learned' | 'imported';

export interface SetupSnapshotSkill {
  name: string;
  version: string | null;
  catalogScope: 'market' | 'team' | null;
  origin: SetupSnapshotSkillOrigin | null;
  enabled: boolean;
}

export interface SetupSnapshotMcpServer {
  id: string;
  name: string;
  transport: 'http' | 'sse';
  url: string;
  headers: Record<string, string>;
  hasToken: boolean;
  credentialKinds?: { bearer: boolean; headers: boolean; url: boolean };
}

export type SetupSnapshotProviderAuth = 'apiKey' | 'oauth' | 'native' | 'none';

export interface SetupSnapshotProvider {
  id: string;
  name: string;
  config: Record<string, unknown>;
  auth: SetupSnapshotProviderAuth;
  urlSecretsRemoved?: true;
}

export interface SetupSnapshotBuiltinTool {
  id: string;
  enabled: boolean;
}

export interface SetupSnapshotAccess {
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean;
  keepAwake: boolean;
}

export interface SetupSnapshotSshHost {
  id: string;
  displayName: string;
  hostname: string;
  port: number;
  user: string;
  hostKey: string | null;
}

export interface SetupSnapshotBuiltinOAuthProvider {
  id: string;
  name: string;
}

export interface SetupSnapshotHints {
  userMemory?: true;
  builtinKeys: string[];
  imChannels: string[];
  sshHostCount: number;
  builtinOAuthProviders?: SetupSnapshotBuiltinOAuthProvider[];
}

export type SetupSnapshotSection =
  | 'settings'
  | 'rendererPrefs'
  | 'plugins'
  | 'skills'
  | 'mcpServers'
  | 'providers'
  | 'builtinTools'
  | 'access'
  | 'hints'
  | 'sshHosts';

export interface SetupSnapshot {
  version: typeof SETUP_SNAPSHOT_VERSION;
  createdAt: number;
  platform: string;
  settings: SetupSnapshotSettingsGroup[];
  rendererPrefs: Record<string, string> | null;
  plugins: SetupSnapshotPlugin[];
  marketSources: SetupSnapshotMarketSource[];
  skills: SetupSnapshotSkill[];
  mcpServers: SetupSnapshotMcpServer[];
  providers: SetupSnapshotProvider[];
  builtinTools: SetupSnapshotBuiltinTool[];
  access: SetupSnapshotAccess;
  hints: SetupSnapshotHints;
  sshHosts: SetupSnapshotSshHost[];
  transfer: number;
  unavailable: SetupSnapshotSection[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@%+~-]{0,255}$/;
const SECTIONS: readonly SetupSnapshotSection[] = [
  'settings',
  'rendererPrefs',
  'plugins',
  'skills',
  'mcpServers',
  'providers',
  'builtinTools',
  'access',
  'hints',
  'sshHosts',
];

export function parseSetupSnapshotRequest(value: unknown): SetupSnapshotRequest {
  const action = isRecord(value) ? value.action : undefined;
  if (action === 'caps' || action === 'snapshot') return { action };
  throw new Error('SETUP_SNAPSHOT_INVALID');
}

export function setupSnapshotCapsVersion(value: unknown): number {
  if (!isRecord(value)) return 0;
  const version = value.setupSnapshot;
  return typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : 0;
}

export function serializedSetupSnapshotBytes(snapshot: SetupSnapshot): number {
  return new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
}

export function parseSetupSnapshot(value: unknown): SetupSnapshot {
  if (!isRecord(value) || value.version !== SETUP_SNAPSHOT_VERSION) {
    throw new Error('SETUP_SNAPSHOT_INVALID');
  }
  const accessRaw = isRecord(value.access) ? value.access : {};
  const hintsRaw = isRecord(value.hints) ? value.hints : {};
  const builtinOAuthProviders = parseBuiltinOAuthProviders(hintsRaw.builtinOAuthProviders);
  return {
    version: SETUP_SNAPSHOT_VERSION,
    createdAt: finiteNumber(value.createdAt) ?? 0,
    platform: boundedString(value.platform, 32) ?? '',
    settings: list(value.settings, SETUP_SNAPSHOT_LIMITS.settingsGroups, parseSettingsGroup),
    rendererPrefs: parseRendererPrefs(value.rendererPrefs),
    plugins: list(value.plugins, SETUP_SNAPSHOT_LIMITS.plugins, parsePlugin),
    marketSources: list(value.marketSources, SETUP_SNAPSHOT_LIMITS.pluginSources, parseMarketSource),
    skills: list(value.skills, SETUP_SNAPSHOT_LIMITS.skills, parseSkill),
    mcpServers: list(value.mcpServers, SETUP_SNAPSHOT_LIMITS.mcpServers, parseMcpServer),
    providers: list(value.providers, SETUP_SNAPSHOT_LIMITS.providers, parseProvider),
    builtinTools: list(value.builtinTools, SETUP_SNAPSHOT_LIMITS.builtinTools, parseBuiltinTool),
    access: {
      remoteControlEnabled: accessRaw.remoteControlEnabled === true,
      remoteDesktopEnabled: accessRaw.remoteDesktopEnabled === true,
      keepAwake: accessRaw.keepAwake === true,
    },
    hints: {
      ...(hintsRaw.userMemory === true ? { userMemory: true as const } : {}),
      builtinKeys: stringList(hintsRaw.builtinKeys, SETUP_SNAPSHOT_LIMITS.hints, 64),
      imChannels: stringList(hintsRaw.imChannels, SETUP_SNAPSHOT_LIMITS.hints, 64),
      sshHostCount: Math.max(0, Math.min(10_000, Math.floor(finiteNumber(hintsRaw.sshHostCount) ?? 0))),
      ...(builtinOAuthProviders.length > 0 ? { builtinOAuthProviders } : {}),
    },
    sshHosts: list(value.sshHosts, SETUP_SNAPSHOT_LIMITS.sshHosts, parseSshHost),
    transfer:
      typeof value.transfer === 'number' && Number.isInteger(value.transfer) && value.transfer > 0
        ? Math.min(value.transfer, 1_000)
        : 0,
    unavailable: Array.isArray(value.unavailable)
      ? [...new Set(value.unavailable.filter((s): s is SetupSnapshotSection =>
          SECTIONS.includes(s as SetupSnapshotSection)))]
      : [],
  };
}

function parseSettingsGroup(value: unknown): SetupSnapshotSettingsGroup | null {
  if (!isRecord(value) || !isId(value.id) || !isRecord(value.values)) return null;
  if (!isJsonValue(value.values, 0) || jsonBytes(value.values) > SETUP_SNAPSHOT_LIMITS.settingsGroupBytes) {
    return null;
  }
  return { id: value.id, values: value.values };
}

function parseRendererPrefs(value: unknown): Record<string, string> | null {
  if (value === null || !isRecord(value)) return null;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= SETUP_SNAPSHOT_LIMITS.rendererPrefs) break;
    if (!isId(key) || typeof raw !== 'string') continue;
    if (new TextEncoder().encode(raw).byteLength > SETUP_SNAPSHOT_LIMITS.rendererPrefBytes) continue;
    out[key] = raw;
    count += 1;
  }
  return out;
}

function parsePlugin(value: unknown): SetupSnapshotPlugin | null {
  if (!isRecord(value) || !isId(value.ghostId)) return null;
  const source = value.source;
  if (
    source !== 'market' &&
    source !== 'custom-market' &&
    source !== 'default-install' &&
    source !== 'manual' &&
    source !== 'builtin'
  ) {
    return null;
  }
  const pluginId = value.pluginId === null ? null : isId(value.pluginId) ? value.pluginId : undefined;
  if (pluginId === undefined) return null;
  if ((source === 'market' || source === 'custom-market') && pluginId === null) return null;
  if ((source === 'manual' || source === 'builtin') && pluginId !== null) return null;
  const namespace = value.namespace === null ? null : isId(value.namespace) ? value.namespace : undefined;
  if (namespace === undefined) return null;
  return {
    ghostId: value.ghostId,
    name: boundedString(value.name, 200) ?? value.ghostId,
    version: boundedString(value.version, 64) ?? '',
    namespace,
    pluginId,
    source,
    marketName: boundedString(value.marketName, 200) ?? null,
    enabled: value.enabled !== false,
    setupReady: typeof value.setupReady === 'boolean' ? value.setupReady : null,
    ...(typeof value.hasUserSecrets === 'boolean' ? { hasUserSecrets: value.hasUserSecrets } : {}),
  };
}

function parseMarketSource(value: unknown): SetupSnapshotMarketSource | null {
  if (!isRecord(value)) return null;
  const name = boundedString(value.name, 200);
  const url = boundedString(value.url, 2048);
  if (!name || !url || !isPortableGitUrl(url)) return null;
  return {
    name,
    url,
    ref: boundedString(value.ref, 256) ?? null,
    sparsePaths: stringList(value.sparsePaths, 64, 512),
  };
}

function parseSkill(value: unknown): SetupSnapshotSkill | null {
  if (!isRecord(value) || !isId(value.name)) return null;
  const origin = value.origin;
  return {
    name: value.name,
    version: boundedString(value.version, 128) ?? null,
    catalogScope: value.catalogScope === 'market' || value.catalogScope === 'team' ? value.catalogScope : null,
    origin:
      origin === 'installed' || origin === 'published' || origin === 'learned' || origin === 'imported'
        ? origin
        : null,
    enabled: value.enabled !== false,
  };
}

function parseMcpServer(value: unknown): SetupSnapshotMcpServer | null {
  if (!isRecord(value) || !isId(value.id)) return null;
  const transport = value.transport;
  const url = boundedString(value.url, 2048);
  if ((transport !== 'http' && transport !== 'sse') || !url || !/^https?:\/\//i.test(url)) return null;
  const headers: Record<string, string> = {};
  if (isRecord(value.headers)) {
    for (const [key, raw] of Object.entries(value.headers).slice(0, 64)) {
      if (typeof raw === 'string' && key.length > 0 && key.length <= 256 && raw.length <= 4096) {
        headers[key] = raw;
      }
    }
  }
  const rawKinds = value.credentialKinds;
  const credentialKinds = isRecord(rawKinds)
    && typeof rawKinds.bearer === 'boolean'
    && typeof rawKinds.headers === 'boolean'
    && typeof rawKinds.url === 'boolean'
    && (rawKinds.bearer || rawKinds.headers || rawKinds.url) === (value.hasToken === true)
    ? { bearer: rawKinds.bearer, headers: rawKinds.headers, url: rawKinds.url }
    : undefined;
  return {
    id: value.id,
    name: boundedString(value.name, 200) ?? value.id,
    transport,
    url,
    headers,
    hasToken: value.hasToken === true,
    ...(credentialKinds ? { credentialKinds } : {}),
  };
}

function parseProvider(value: unknown): SetupSnapshotProvider | null {
  if (!isRecord(value) || !isId(value.id) || !isRecord(value.config)) return null;
  if (!isJsonValue(value.config, 0) || jsonBytes(value.config) > SETUP_SNAPSHOT_LIMITS.providerBytes) return null;
  if (value.config.id !== value.id) return null;
  const auth = value.auth;
  if (auth !== 'apiKey' && auth !== 'oauth' && auth !== 'native' && auth !== 'none') return null;
  return {
    id: value.id,
    name: boundedString(value.name, 200) ?? value.id,
    config: value.config,
    auth,
    ...(value.urlSecretsRemoved === true ? { urlSecretsRemoved: true as const } : {}),
  };
}

const SSH_ALIAS_RE = /^[A-Za-z0-9._@:+-]{1,255}$/;
const SSH_HOSTNAME_RE = /^[A-Za-z0-9._:%[\]-]{1,255}$/;
const SSH_USER_RE = /^[A-Za-z0-9._@+-]{1,128}$/;

function parseSshHost(value: unknown): SetupSnapshotSshHost | null {
  if (!isRecord(value)) return null;
  const { id, hostname, user, port } = value;
  if (typeof id !== 'string' || !SSH_ALIAS_RE.test(id)) return null;
  if (typeof hostname !== 'string' || !SSH_HOSTNAME_RE.test(hostname)) return null;
  if (typeof user !== 'string' || !SSH_USER_RE.test(user)) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const hostKey =
    typeof value.hostKey === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value.hostKey) ? value.hostKey : null;
  return { id, displayName: boundedString(value.displayName, 200) ?? id, hostname, port, user, hostKey };
}

function parseBuiltinTool(value: unknown): SetupSnapshotBuiltinTool | null {
  if (!isRecord(value) || !isId(value.id) || typeof value.enabled !== 'boolean') return null;
  return { id: value.id, enabled: value.enabled };
}

function parseBuiltinOAuthProviders(value: unknown): SetupSnapshotBuiltinOAuthProvider[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: SetupSnapshotBuiltinOAuthProvider[] = [];
  for (const item of value) {
    if (out.length >= SETUP_SNAPSHOT_LIMITS.hints) break;
    if (!isRecord(item) || !isId(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, name: boundedString(item.name, 200) ?? item.id });
  }
  return out;
}

export function isPortableGitUrl(url: string): boolean {
  if (/^git@[A-Za-z0-9.-]+:[^\s]+$/.test(url)) return true;
  try {
    const parsed = new URL(url);
    if (parsed.password !== '') return false;
    if (parsed.protocol === 'https:') return parsed.username === '';
    return parsed.protocol === 'ssh:';
  } catch {
    return false;
  }
}

function list<T>(value: unknown, max: number, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    if (out.length >= max) break;
    const parsed = parse(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function stringList(value: unknown, max: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= maxLength),
    ),
  ].slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function boundedString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function isJsonValue(value: unknown, depth: number): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  if (isRecord(value)) {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
    return Object.entries(value).every(
      ([key, item]) => key !== '__proto__' && isJsonValue(item, depth + 1),
    );
  }
  return false;
}
