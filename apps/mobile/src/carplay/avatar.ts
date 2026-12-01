import { Image, type ImageSourcePropType } from 'react-native';
import type { RemoteResourceAvatar } from '@cindy/device-link';
import { chatMemberAvatar, type ChatActor } from '@/chat/chatServerClient';
import { createPeerFileCache } from '@/device-link/peerFileCache';
import { cachedBotItem, readRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import type { CarPlayCompanionRow } from './native';

const TEAMMATE_COLLECTION_ID = 'teammates';
const CINDY_PRESET = 'cindy://avatar/preset/cindy';

const PRESET_AVATARS: Record<string, ImageSourcePropType> = {
  'cindy://avatar/preset/cindy': require('../../assets/bot-presets/cindy.png'),
  'cindy://avatar/preset/dash': require('../../assets/bot-presets/dash.png'),
  'cindy://avatar/preset/lizi': require('../../assets/bot-presets/lizi.png'),
};

export type CarPlayAvatarDescriptor =
  | { kind: 'file'; uri: string; fallbackText: string }
  | { kind: 'remote'; url: string; identity: string; fallbackUri?: string; fallbackText: string }
  | { kind: 'cached-only'; identity: string; fallbackUri?: string; fallbackText: string }
  | { kind: 'emoji'; emoji: string; fallbackText: string }
  | { kind: 'text'; fallbackText: string };

export function companionMonogram(name: string): string {
  return Array.from(name.trim())[0] ?? 'C';
}

function resolveBundledPresetUri(presetKey: string): string | null {
  const asset = PRESET_AVATARS[presetKey];
  if (asset === undefined) return null;
  const resolved = Image.resolveAssetSource?.(asset);
  return typeof resolved?.uri === 'string' && resolved.uri.trim() ? resolved.uri.trim() : null;
}

function descriptorForPreset(presetKey: string, fallbackText: string): CarPlayAvatarDescriptor | null {
  const uri = resolveBundledPresetUri(presetKey);
  if (uri?.startsWith('file://')) {
    return { kind: 'file', uri, fallbackText };
  }
  if (uri && /^https?:\/\//i.test(uri)) {
    return { kind: 'remote', url: uri, identity: JSON.stringify(['preset', presetKey]), fallbackText };
  }
  return null;
}

function defaultCindyFallbackUri(
  actor: Pick<ChatActor, 'externalId'>,
  cindyIds: readonly string[],
): string | undefined {
  if (actor.externalId !== 'cindy-default' && !cindyIds.includes(actor.externalId)) return undefined;
  const uri = resolveBundledPresetUri(CINDY_PRESET);
  return uri?.startsWith('file://') ? uri : undefined;
}

/**
 * Classifies a companion's avatar using the same rules as mobile chat & desktop cloud sync:
 * - Public HTTPS image URLs reuse `peerFileCache` under the same `['', url]` identity as `RemoteCompanionAvatar`.
 * - Bundled preset identifiers (`cindy://avatar/preset/...`) resolve to packaged artwork; a Cindy preset
 *   companion without an explicit cloud avatar defaults to Cindy's preset artwork (matching desktop materialize).
 * - When cloud `actor.avatar` is empty, cached phone teammate metadata (`cachedDisplayAvatar`) supplies
 *   already-cached custom portraits (`[deviceId, mediaUrl]` disk-only lookup), presets, or emojis.
 * - Short emoji identities render natively as circular emoji badges; everything else falls back to a monogram.
 */
export function describeCarPlayCompanionAvatar(
  actor: Pick<ChatActor, 'externalId' | 'name' | 'avatar' | 'homeDeviceId'>,
  cindyIds: readonly string[],
  cachedDisplayAvatar?: RemoteResourceAvatar | null,
): CarPlayAvatarDescriptor {
  const fallbackText = companionMonogram(actor.name);
  const cindyFallbackUri = defaultCindyFallbackUri(actor, cindyIds);
  const { avatar, avatarUrl } = chatMemberAvatar(actor.avatar);

  if (avatarUrl) {
    return {
      kind: 'remote',
      url: avatarUrl,
      identity: JSON.stringify(['', avatarUrl]),
      ...(cindyFallbackUri ? { fallbackUri: cindyFallbackUri } : {}),
      fallbackText,
    };
  }
  if (avatar in PRESET_AVATARS) {
    const preset = descriptorForPreset(avatar, fallbackText);
    if (preset) return preset;
  }
  if (avatar && !avatar.startsWith('cindy://')) {
    return { kind: 'emoji', emoji: avatar, fallbackText };
  }

  if (cachedDisplayAvatar) {
    if (cachedDisplayAvatar.kind === 'asset' && cachedDisplayAvatar.value in PRESET_AVATARS) {
      const preset = descriptorForPreset(cachedDisplayAvatar.value, fallbackText);
      if (preset) return preset;
    }
    if (cachedDisplayAvatar.kind === 'media' && cachedDisplayAvatar.value && actor.homeDeviceId) {
      return {
        kind: 'cached-only',
        identity: JSON.stringify([actor.homeDeviceId, cachedDisplayAvatar.value]),
        ...(cindyFallbackUri ? { fallbackUri: cindyFallbackUri } : {}),
        fallbackText,
      };
    }
    if (cachedDisplayAvatar.kind === 'emoji' && cachedDisplayAvatar.value.trim()) {
      return { kind: 'emoji', emoji: cachedDisplayAvatar.value.trim(), fallbackText };
    }
  }

  if (actor.externalId === 'cindy-default' || cindyIds.includes(actor.externalId)) {
    const preset = descriptorForPreset(CINDY_PRESET, fallbackText);
    if (preset) return preset;
  }

  return { kind: 'text', fallbackText };
}

function cachedAvatarForActor(userId: string, actor: Pick<ChatActor, 'externalId' | 'homeDeviceId'>): RemoteResourceAvatar | null {
  if (!userId || !actor.homeDeviceId) return null;
  return cachedBotItem(userId, TEAMMATE_COLLECTION_ID, actor.homeDeviceId, actor.externalId)?.display.avatar ?? null;
}

export type CarPlayHostMeta = {
  name?: string;
  online?: boolean | null;
};

export function buildCarPlayCompanionRow(
  actor: Pick<ChatActor, 'id' | 'externalId' | 'name' | 'avatar' | 'homeDeviceId'>,
  cindyIds: readonly string[],
  cachedUris: ReadonlyMap<string, string>,
  userId = '',
  hostMeta?: CarPlayHostMeta,
): CarPlayCompanionRow {
  const descriptor = describeCarPlayCompanionAvatar(actor, cindyIds, cachedAvatarForActor(userId, actor));
  const row: CarPlayCompanionRow = { id: actor.id, name: actor.name, avatarText: descriptor.fallbackText };
  if (descriptor.kind === 'file') {
    row.avatarUri = descriptor.uri;
  } else if (descriptor.kind === 'remote' || descriptor.kind === 'cached-only') {
    const uri = cachedUris.get(descriptor.identity) ?? descriptor.fallbackUri;
    if (uri) row.avatarUri = uri;
  } else if (descriptor.kind === 'emoji') {
    row.avatarEmoji = descriptor.emoji;
  }
  const hostName = hostMeta?.name?.trim();
  if (hostName) {
    row.hostName = hostName;
  }
  if (typeof hostMeta?.online === 'boolean') {
    row.hostOnline = hostMeta.online ? '1' : '0';
  }
  return row;
}

/**
 * Resolves remote/dev-preset/phone-cached companion avatars into local `file://` URIs via the
 * existing account-scoped `peerFileCache`. Disk lookups run first (works offline/locked); uncached
 * HTTPS entries download in priority order (selected companion first) and invoke `onUpdate` as each
 * becomes available. Never throws or blocks CarPlay readiness.
 */
export async function resolveCarPlayCompanionAvatars(options: {
  owner: string;
  userId: string;
  actors: readonly ChatActor[];
  selectedId: string | null;
  cindyIds: readonly string[];
  cachedUris: Map<string, string>;
  isCurrent: () => boolean;
  onUpdate: () => void;
}): Promise<void> {
  const { owner, userId, actors, selectedId, cindyIds, cachedUris, isCurrent, onUpdate } = options;
  if (!isCurrent()) return;

  // Hydrate the phone's cached teammate snapshot once so disk-cached custom avatars are visible
  // even after a cold CarPlay-only launch where no phone screen has mounted yet.
  const beforeCached = actors.map((actor) => cachedAvatarForActor(userId, actor));
  if (userId) {
    await readRemoteResourceSnapshot(userId).catch(() => undefined);
  }
  if (!isCurrent()) return;

  let snapshotRevealedImmediateAvatar = false;
  const targets = new Map<string, { url: string | null; identity: string; priority: number }>();
  for (let index = 0; index < actors.length; index++) {
    const actor = actors[index]!;
    const afterCached = cachedAvatarForActor(userId, actor);
    const desc = describeCarPlayCompanionAvatar(actor, cindyIds, afterCached);
    if (!beforeCached[index] && afterCached && (desc.kind === 'file' || desc.kind === 'emoji')) {
      snapshotRevealedImmediateAvatar = true;
    }
    if ((desc.kind !== 'remote' && desc.kind !== 'cached-only') || cachedUris.has(desc.identity)) continue;
    const priority = actor.id === selectedId ? 0 : 1;
    const url = desc.kind === 'remote' ? desc.url : null;
    const prev = targets.get(desc.identity);
    if (!prev || priority < prev.priority || (!prev.url && url)) {
      targets.set(desc.identity, {
        url: prev?.url ?? url,
        identity: desc.identity,
        priority: prev ? Math.min(prev.priority, priority) : priority,
      });
    }
  }
  if (snapshotRevealedImmediateAvatar && isCurrent()) onUpdate();
  if (targets.size === 0 || !isCurrent()) return;

  const cache = await createPeerFileCache(owner).catch(() => null);
  if (!cache || !isCurrent()) return;

  const ordered = [...targets.values()].sort((a, b) => a.priority - b.priority);
  const misses: Array<{ url: string; identity: string }> = [];
  let updatedFromDisk = false;

  for (const target of ordered) {
    if (!isCurrent()) return;
    const hit = await cache.lookupAvatar(target.identity).catch(() => null);
    if (!isCurrent()) return;
    if (hit?.uri?.startsWith('file://')) {
      cachedUris.set(target.identity, hit.uri);
      updatedFromDisk = true;
    } else if (target.url) {
      misses.push({ url: target.url, identity: target.identity });
    }
  }
  if (updatedFromDisk && isCurrent()) onUpdate();

  for (const target of misses) {
    if (!isCurrent()) return;
    const stored = await cache.storeAvatar(target.identity, target.url, 'image/png', isCurrent).catch(() => false);
    if (!stored || !isCurrent()) continue;
    const hit = await cache.lookupAvatar(target.identity).catch(() => null);
    if (isCurrent() && hit?.uri?.startsWith('file://')) {
      cachedUris.set(target.identity, hit.uri);
      onUpdate();
    }
  }
}
