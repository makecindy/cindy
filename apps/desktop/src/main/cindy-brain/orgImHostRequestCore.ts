import {
  GHOST_ORG_IM_PROVIDERS,
  type GhostOpenOrgImSettingsResult,
  type GhostOrgImProvider,
  type GhostOrgImStatusResult,
} from '../../shared/ghost.js';
import type { ProviderHookView } from '../../shared/hookControlIpc.js';

export type OrgImLaneSnapshot = Pick<ProviderHookView, 'url' | 'enabled'> & {
  binding: Pick<NonNullable<ProviderHookView['binding']>, 'state' | 'scopeName'> | null;
};

export const ORG_IM_SETTINGS_SECTION: Readonly<Record<GhostOrgImProvider, string>> = {
  wecom: 'imBot.cindy.wecom',
  dingtalk: 'imBot.cindy.dingtalk',
};

const ORG_IM_BOT_NAME_MAX = 64;

const laneSources = new Map<GhostOrgImProvider, () => OrgImLaneSnapshot | null>();

export function setOrgImLaneSource(
  provider: GhostOrgImProvider,
  source: (() => OrgImLaneSnapshot | null) | null,
): void {
  if (source) laneSources.set(provider, source);
  else laneSources.delete(provider);
}

export function readRegisteredOrgImLane(provider: GhostOrgImProvider): OrgImLaneSnapshot | null {
  return laneSources.get(provider)?.() ?? null;
}

export function orgImProviderOf(payload: unknown): GhostOrgImProvider | null {
  const provider = (payload as { provider?: unknown } | null)?.provider;
  return (GHOST_ORG_IM_PROVIDERS as readonly unknown[]).includes(provider)
    ? (provider as GhostOrgImProvider)
    : null;
}

export function orgImPluginDiscoverUrl(wsUrl: unknown): string | null {
  if (typeof wsUrl !== 'string' || wsUrl.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(wsUrl.trim());
  } catch {
    return null;
  }
  const protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : null;
  if (!protocol || !url.host || url.username || url.password) return null;
  return `${protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}/plugin/discover`;
}

export function sanitizeOrgImBotName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const flattened = value
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\p{Cc}\u2028\u2029\s]+/gu, ' ')
    .trim();
  let name = '';
  for (const char of flattened) {
    if (name.length + char.length > ORG_IM_BOT_NAME_MAX) break;
    name += char;
  }
  name = name.trim();
  return name === '' ? null : name;
}

export function readOrgImStatus(
  payload: unknown,
  readLane: (provider: GhostOrgImProvider) => OrgImLaneSnapshot | null,
): GhostOrgImStatusResult {
  const provider = orgImProviderOf(payload);
  if (!provider) return { ok: false, errorCode: 'INVALID_REQUEST' };
  const lane = readLane(provider);
  if (!lane) return { ok: false, errorCode: 'HOST_NOT_READY' };
  const linked = lane.binding?.state === 'confirmed';
  return {
    ok: true,
    provider,
    discoverUrl: orgImPluginDiscoverUrl(lane.url),
    enabled: lane.enabled === true,
    linked,
    botName: linked ? sanitizeOrgImBotName(lane.binding?.scopeName) : null,
  };
}

export const ORG_IM_PLUGIN_ID: Readonly<Record<GhostOrgImProvider, string>> = {
  wecom: 'wecom',
  dingtalk: 'dingtalk',
};

export interface OrgImRequestingGhost {
  enabled: boolean;
  approval: { state: string };
  manifest: { id: string };
  namespace?: string | null;
  trust?: unknown;
}

export interface OpenOrgImSettingsPorts {
  getGhost(ghostId: string): OrgImRequestingGhost | null;
  isOfficialTrust(trust: unknown): boolean;
  consumeUserGesture(ghostId: string): boolean;
  open(section: string, connect: GhostOrgImProvider | null): void;
}

export function openOrgImSettings(
  ghostId: string,
  payload: unknown,
  ports: OpenOrgImSettingsPorts,
): GhostOpenOrgImSettingsResult {
  const provider = orgImProviderOf(payload);
  if (!provider) return { ok: false, errorCode: 'INVALID_REQUEST' };
  const intent = (payload as { intent?: unknown }).intent;
  if (intent !== undefined && intent !== 'connect') return { ok: false, errorCode: 'INVALID_REQUEST' };
  const ghost = ports.getGhost(ghostId);
  if (!ghost?.enabled || ghost.approval.state !== 'approved') return { ok: false, errorCode: 'PERMISSION_DENIED' };
  if (!ports.consumeUserGesture(ghostId)) return { ok: false, errorCode: 'PERMISSION_DENIED' };
  const connect = intent === 'connect' &&
    ghost.manifest.id === ORG_IM_PLUGIN_ID[provider] &&
    !ghost.namespace &&
    ports.isOfficialTrust(ghost.trust);
  try {
    ports.open(ORG_IM_SETTINGS_SECTION[provider], connect ? provider : null);
  } catch {
    return { ok: false, errorCode: 'HOST_NOT_READY' };
  }
  return { ok: true };
}
