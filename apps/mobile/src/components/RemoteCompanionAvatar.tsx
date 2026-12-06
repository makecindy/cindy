import { useEffect, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import type { RemoteResourceAvatar } from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { resolveMobileRemoteMedia, type MobileRemoteMediaPresignResult } from '@/session/remoteMedia';
import { DEVICE_LINK_API_BASE_URL, getActiveMobileSessionRealm } from '@/config/env';
import { createPeerFileCache } from '@/device-link/peerFileCache';
import { useTheme } from '@/theme';
import { lineHeight, radius, typeScale } from '@/theme/tokens';

const presets: Record<string, number> = {
  'cindy://avatar/preset/cindy': require('../../assets/bot-presets/cindy.png'),
  'cindy://avatar/preset/dash': require('../../assets/bot-presets/dash.png'),
  'cindy://avatar/preset/lizi': require('../../assets/bot-presets/lizi.png'),
};

const MAX_MEMORY_AVATARS = 256;
/** Synchronous memory mirror of disk-cached `file://` URIs to prevent remount/scroll flicker. */
const resolvedAvatarUriCache = new Map<string, string>();
/** In-flight deduplication so sibling rows with the same avatar trigger one disk/network read. */
const inflightAvatarReads = new Map<
  string,
  { task: Promise<string | null>; subscribers: Set<(uri: string) => void>; latestUri: string | null }
>();

subscribeMobileAuthOwner(() => {
  resolvedAvatarUriCache.clear();
  inflightAvatarReads.clear();
});

function rememberResolvedAvatar(binding: string, uri: string): void {
  if (!uri.startsWith('file://')) return;
  resolvedAvatarUriCache.delete(binding);
  resolvedAvatarUriCache.set(binding, uri);
  while (resolvedAvatarUriCache.size > MAX_MEMORY_AVATARS) {
    const oldest = resolvedAvatarUriCache.keys().next();
    if (oldest.done) break;
    resolvedAvatarUriCache.delete(oldest.value);
  }
}

export function clearRemoteCompanionAvatarMemoryCache(): void {
  resolvedAvatarUriCache.clear();
  inflightAvatarReads.clear();
}

export function useCachedRemoteAvatarUri({
  avatar,
  imageUrl,
  deviceId,
  online,
}: {
  avatar?: RemoteResourceAvatar;
  imageUrl?: string | null;
  deviceId: string;
  online: boolean;
}): {
  uri: string | null;
  binding: string;
  invalidateMemory: () => void;
} {
  const auth = useAuth();
  const { invoke } = useDeviceLinkActions();
  const value = avatar?.value || '';
  const realm = getActiveMobileSessionRealm();
  const owner = JSON.stringify([realm, auth.user?.id ?? '']);
  const identity = JSON.stringify([imageUrl ? '' : deviceId, imageUrl || value]);
  const binding = JSON.stringify([owner, auth.accountGeneration, identity]);
  const current = useRef(binding);
  current.current = binding;
  const [image, setImage] = useState<{ binding: string; uri: string } | null>(() => {
    const hit = resolvedAvatarUriCache.get(binding);
    return hit ? { binding, uri: hit } : null;
  });

  useEffect(() => {
    let cancelled = false;
    if (!imageUrl && avatar?.kind !== 'media') return;
    const memHit = resolvedAvatarUriCache.get(binding);
    if (memHit) {
      setImage({ binding, uri: memHit });
      return;
    }
    const active = () =>
      !cancelled && current.current === binding && getActiveMobileSessionRealm() === realm;
    const inflightKey = JSON.stringify([binding, online]);
    let entry = inflightAvatarReads.get(inflightKey);
    if (!entry) {
      const ownerSnapshot = getMobileAuthOwner();
      const stillOwned = () =>
        isMobileAuthOwnerCurrent(ownerSnapshot) && getActiveMobileSessionRealm() === realm;
      const subscribers = new Set<(uri: string) => void>();
      const newEntry: {
        task: Promise<string | null>;
        subscribers: Set<(uri: string) => void>;
        latestUri: string | null;
      } = {
        task: Promise.resolve(null),
        subscribers,
        latestUri: null,
      };
      const emitUri = (uri: string) => {
        if (!stillOwned()) return;
        newEntry.latestUri = uri;
        for (const fn of subscribers) fn(uri);
      };
      const task = (async (): Promise<string | null> => {
        const cache = auth.user?.id ? await createPeerFileCache(owner).catch(() => null) : null;
        if (!stillOwned()) return null;
        const hit = await cache?.lookupAvatar(identity).catch(() => null);
        if (!stillOwned()) return null;
        if (hit) {
          rememberResolvedAvatar(binding, hit.uri);
          emitUri(hit.uri);
          return hit.uri;
        }
        // Only a cache miss needs a live computer. Public URLs do not depend on it.
        if (!imageUrl && !online) return null;
        const maker = createMobileMakerTransport({
          deviceId,
          invoke,
          isCurrent: stillOwned,
        });
        const result = imageUrl
          ? { url: imageUrl, mimeType: 'image/png', previewable: true }
          : await resolveMobileRemoteMedia(
              { kind: 'image', url: value },
              {
                fetchRemoteMedia: maker.fetchRemoteMedia,
                presignGet: (key) =>
                  auth.apiFetch<MobileRemoteMediaPresignResult>('/api/device-link/media/presign-get', {
                    baseUrl: DEVICE_LINK_API_BASE_URL,
                    method: 'POST',
                    body: { key },
                  }),
              },
              { thumbnail: true },
            );
        if (!stillOwned() || !result.previewable || !result.mimeType.startsWith('image/')) return null;
        emitUri(result.url);
        const savedOk = await cache
          ?.storeAvatar(identity, result.url, result.mimeType, stillOwned)
          .catch(() => false);
        if (savedOk && stillOwned()) {
          const saved = await cache?.lookupAvatar(identity).catch(() => null);
          if (saved && stillOwned()) {
            rememberResolvedAvatar(binding, saved.uri);
            emitUri(saved.uri);
            return saved.uri;
          }
        }
        return stillOwned() ? result.url : null;
      })()
        .catch(() => null)
        .finally(() => {
          if (inflightAvatarReads.get(inflightKey)?.task === task) {
            inflightAvatarReads.delete(inflightKey);
          }
        });
      newEntry.task = task;
      entry = newEntry;
      inflightAvatarReads.set(inflightKey, entry);
    } else if (entry.latestUri) {
      setImage({ binding, uri: entry.latestUri });
    }
    const onUri = (resolvedUri: string) => {
      if (active()) setImage({ binding, uri: resolvedUri });
    };
    entry.subscribers.add(onUri);
    void entry.task.then((resolvedUri) => {
      if (active() && resolvedUri) {
        setImage({ binding, uri: resolvedUri });
      }
    });
    return () => {
      cancelled = true;
      entry?.subscribers.delete(onUri);
    };
  }, [auth.apiFetch, auth.user?.id, avatar?.kind, binding, deviceId, identity, imageUrl, invoke, online, owner, realm, value]);

  const resolvedUri =
    image?.binding === binding ? image.uri : (resolvedAvatarUriCache.get(binding) ?? null);
  return {
    uri: resolvedUri,
    binding,
    invalidateMemory: () => {
      resolvedAvatarUriCache.delete(binding);
    },
  };
}

/** `framed` draws its own circle for callers without an avatar container (inline rows and status lines). */
export function RemoteCompanionAvatar({ avatar, imageUrl, deviceId, name, online, size = 40, framed = false }: { avatar?: RemoteResourceAvatar; imageUrl?: string | null; deviceId: string; name: string; online: boolean; size?: number; framed?: boolean }) {
  const { colors } = useTheme();
  const value = avatar?.value || '';
  const { uri, binding, invalidateMemory } = useCachedRemoteAvatarUri({ avatar, imageUrl, deviceId, online });
  const [failedBinding, setFailedBinding] = useState<string | null>(null);
  useEffect(() => { setFailedBinding(null); }, [binding, online, uri]);
  const failed = failedBinding === binding;
  const source = (!imageUrl && presets[value]) || (uri ? { uri } : null);
  if (source && !failed) {
    return (
      <Image
        source={source}
        onError={() => {
          invalidateMemory();
          setFailedBinding(binding);
        }}
        style={[styles.image, { width: size, height: size }]}
      />
    );
  }
  const glyph = avatar?.kind === 'emoji' ? value : avatar?.fallbackText || Array.from(name)[0];
  if (!framed) return <Text style={{ color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body }}>{glyph}</Text>;
  return <View style={[styles.frame, { width: size, height: size, backgroundColor: colors.surfaceChip }]}>
    <Text style={{ color: colors.textPrimary, fontSize: Math.round(size / 2), lineHeight: Math.round(size * 0.7) }}>{glyph}</Text>
  </View>;
}
const styles = StyleSheet.create({
  image: { width: 40, height: 40, borderRadius: radius.pill },
  frame: { alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill, overflow: 'hidden' },
});
