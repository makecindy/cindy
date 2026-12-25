import { providerShareFavoriteSource, type ProviderShareFavoriteSource } from './modelFavorites.js';
import { PROVIDER_RUNNING_TURNS_FIELD } from './providerGroup.js';
import { providerShareIdentifier, sharedTaskDeviceId } from './protocol.js';

export const PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL = 'maker:provider-share:received-catalogs';

export type ProviderSharePickerState = 'available' | 'offline' | 'paused';

export function providerSharePickerState(share: {
  status: string;
  hostOnline?: boolean;
  standbyOnline?: boolean;
}): ProviderSharePickerState {
  if (share.status !== 'active') return 'paused';
  return share.hostOnline === true || share.standbyOnline === true ? 'available' : 'offline';
}

export const PROVIDER_SHARE_NEUTRAL_DEVICE_NAME = 'Cindy';

export const PROVIDER_SHARE_GROUP_SIZE_FIELD = 'groupSize';
const MAX_SHARE_GROUP_SIZE = 512;

export function readProviderShareGroupSize(provider: unknown): number | null {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_SHARE_GROUP_SIZE_FIELD];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SHARE_GROUP_SIZE
    ? value
    : null;
}

export const PROVIDER_SHARE_GROUP_STATUS_REQUEST = 'includeSharedGroupStatus';
export const PROVIDER_SHARE_GROUP_STATUS_FIELD = 'groupStatus';
export const PROVIDER_SHARE_GROUP_STATES = [
  'available', 'busy', 'cooling', 'offline', 'paused', 'unavailable', 'needs-update', 'unknown',
] as const;
export type ProviderShareGroupState = typeof PROVIDER_SHARE_GROUP_STATES[number];

export function readProviderShareGroupStatus(provider: unknown): ProviderShareGroupState[] | null {
  const size = readProviderShareGroupSize(provider);
  if (size === null) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_SHARE_GROUP_STATUS_FIELD];
  if (!Array.isArray(value) || value.length !== size) return null;
  return Array.from(value, (state) => PROVIDER_SHARE_GROUP_STATES.includes(state) ? state : 'unknown');
}

export const PROVIDER_SHARE_GUEST_RUNNING_FIELD = 'guestRunning';
const MAX_SHARE_GUEST_RUNNING = 4096;

export function readProviderShareGuestRunning(provider: unknown): number | null {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
  const value = (provider as Record<string, unknown>)[PROVIDER_SHARE_GUEST_RUNNING_FIELD];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_SHARE_GUEST_RUNNING
    ? value
    : null;
}

export interface ProviderShareReceivedCatalog {
  agentDeviceId: string;
  shareId: string;
  providerId: string;
  providerLabel: string;
  deviceName: string;
  owner: { displayName: string; avatarUrl: string | null };
  status: 'active' | 'paused';
  hostOnline: boolean;
  favoriteSource?: ProviderShareFavoriteSource;
  catalog: unknown;
}

const MAX_SHARES = 64;

const EMAIL_LIKE = /[^\s@＠<>()[\]{},;:"'`·]+[@＠][^\s@＠<>()[\]{},;:"'`·]+/g;
const EDGE_SEPARATORS = /^[\s·•|:：\-–—/]+|[\s·•|:：\-–—/]+$/g;
const GENERATED_ACCOUNT_NAME = /^(?:OpenAI|Anthropic|Claude|xAI|Grok|Cindy AI)\s*·/;
const COPY_SUFFIX = /\s\((?:[2-9]|[1-9]\d+)\)$/;
const EMPTY_BRACKETS = /\(\s*\)|\[\s*\]|（\s*）|<\s*>/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function removeIdentity(label: string, identity: string): string {
  const value = identity.trim();
  const local = value.includes('@') ? value.slice(0, value.indexOf('@')) : '';
  let out = label.replace(new RegExp(escapeRegExp(value), 'gi'), ' ');
  if (local.length >= 3) out = out.replace(new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(local)}(?![A-Za-z0-9])`, 'gi'), '$1 ');
  return out;
}

function stripUrlSecrets(value: string): string {
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.search && !url.hash) return value;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return value;
  }
}

function scrubSharedProviderFields(value: unknown, depth: number, upstreamAccess = false): unknown {
  if (typeof value === 'string') return stripUrlSecrets(value);
  if (!value || typeof value !== 'object' || depth > 8) return value;
  if (Array.isArray(value)) return value.map((item) => scrubSharedProviderFields(item, depth + 1, upstreamAccess));
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'upstreamGuide' && !(upstreamAccess && key === 'applyUrl'))
    .map(([key, item]) => [key, scrubSharedProviderFields(item, depth + 1, key === 'upstreamAccess')]));
}

export function scrubProviderShareLabel(label: string, identities: readonly (string | undefined)[] = [], fallback = 'Provider'): string {
  const suffix = COPY_SUFFIX.exec(label)?.[0] ?? '';
  let out = label.slice(0, label.length - suffix.length);
  let accountBound = false;
  for (const identity of identities) {
    if (typeof identity !== 'string' || !identity.trim()) continue;
    accountBound = true;
    out = removeIdentity(out, identity);
  }
  out = out.replace(EMAIL_LIKE, ' ').replace(EMPTY_BRACKETS, ' ').replace(/\s*[·•|]\s*(?=[·•|])/g, '').replace(EDGE_SEPARATORS, '');
  if (accountBound || GENERATED_ACCOUNT_NAME.test(out)) out = out.replace(/\s*·[\s\S]*$/, '');
  out = out.replace(EDGE_SEPARATORS, '').replace(/\s{2,}/g, ' ').trim();
  return out ? `${out}${suffix}` : fallback;
}

function accountIdentity(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const identity = (value as { identity?: unknown }).identity;
  return typeof identity === 'string' ? identity : undefined;
}

export function scrubSharedProvider<T>(provider: T): T {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return provider;
  const groupSize = readProviderShareGroupSize(provider);
  const groupStatus = readProviderShareGroupStatus(provider);
  const guestRunning = readProviderShareGuestRunning(provider);
  const { subscriptionAccount, openAiAccount, subscriptionPoolAlias: _poolAlias, ...fields } = provider as Record<string, unknown>;
  delete fields.subscriptionPoolTarget;
  delete fields.subscriptionAccountKeys;
  delete fields.group;
  delete fields.customIcon;
  delete fields.customName;
  if (fields.id === 'xd' || fields.source === 'organization' || fields.logoKind === 'personal' || fields.logoKind === 'work' || (typeof fields.logoKind === 'string' && fields.logoKind.startsWith('mark-'))) delete fields.logoKind;
  delete fields[PROVIDER_RUNNING_TURNS_FIELD];
  delete fields[PROVIDER_SHARE_GROUP_SIZE_FIELD];
  delete fields[PROVIDER_SHARE_GROUP_STATUS_FIELD];
  delete fields[PROVIDER_SHARE_GUEST_RUNNING_FIELD];
  if (groupSize !== null) fields[PROVIDER_SHARE_GROUP_SIZE_FIELD] = groupSize;
  if (groupSize !== null && fields.connected === false) fields.connected = true;
  if (groupStatus !== null) fields[PROVIDER_SHARE_GROUP_STATUS_FIELD] = groupStatus;
  if (guestRunning !== null) fields[PROVIDER_SHARE_GUEST_RUNNING_FIELD] = guestRunning;
  const rest = scrubSharedProviderFields(fields, 0) as Record<string, unknown>;
  if (typeof rest.name === 'string') {
    rest.name = scrubProviderShareLabel(rest.name, [accountIdentity(subscriptionAccount), accountIdentity(openAiAccount)],
      typeof rest.id === 'string' ? rest.id : 'Provider');
  }
  return rest as T;
}

export function scrubSharedProviderCatalog<T>(catalog: T): T {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return catalog;
  const value = catalog as Record<string, unknown>;
  if (!Array.isArray(value.providers)) return catalog;
  return { ...value, providers: value.providers.map(scrubSharedProvider) } as T;
}

function text(value: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Invalid provider share catalog text');
  }
  return value;
}

function avatar(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function readFavoriteSource(
  item: Record<string, unknown>,
  shareId: string,
  providerId: string,
): ProviderShareFavoriteSource | undefined {
  const raw = item.favoriteSource;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const owner = source.owner && typeof source.owner === 'object' && !Array.isArray(source.owner)
    ? source.owner as Record<string, unknown> : {};
  const region = owner.region === 'cn' || owner.region === 'global' ? owner.region : undefined;
  if (!region) return undefined;
  try {
    const favoriteSource: ProviderShareFavoriteSource = {
      shareId: providerShareIdentifier(source.shareId),
      memberId: providerShareIdentifier(source.memberId),
      providerId: text(source.providerId, 256),
      owner: { region },
    };
    if (favoriteSource.shareId !== shareId || favoriteSource.providerId !== providerId) return undefined;
    providerShareFavoriteSource(favoriteSource);
    return favoriteSource;
  } catch {
    return undefined;
  }
}

export function parseProviderShareReceivedCatalogs(value: unknown): ProviderShareReceivedCatalog[] {
  const shares = value && typeof value === 'object' && !Array.isArray(value) ? (value as { shares?: unknown }).shares : undefined;
  if (!Array.isArray(shares)) return [];
  const out: ProviderShareReceivedCatalog[] = [];
  for (const raw of shares.slice(0, MAX_SHARES)) {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const shareId = providerShareIdentifier(item.shareId);
      if (item.agentDeviceId !== `share:${shareId}`) continue;
      const owner = item.owner && typeof item.owner === 'object' ? item.owner as Record<string, unknown> : {};
      const providerId = text(item.providerId, 256);
      const favoriteSource = readFavoriteSource(item, shareId, providerId);
      out.push({
        agentDeviceId: `share:${shareId}`,
        shareId,
        providerId,
        providerLabel: scrubProviderShareLabel(text(item.providerLabel, 256)),
        deviceName: text(sharedTaskDeviceId(item.deviceName), 256),
        owner: { displayName: text(owner.displayName, 128), avatarUrl: avatar(owner.avatarUrl) },
        status: item.status === 'paused' ? 'paused' : 'active',
        hostOnline: item.hostOnline === true,
        ...(favoriteSource ? { favoriteSource } : {}),
        catalog: scrubSharedProviderCatalog(item.catalog ?? null),
      });
    } catch {
    }
  }
  return out;
}
