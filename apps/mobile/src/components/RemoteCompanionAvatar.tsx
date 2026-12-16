import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import type { RemoteResourceAvatar } from '@cindy/device-link';
import { botGroupPictureUrl } from '@cindy/maker-shared/botGroupChat';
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
  'cindy://avatar/preset/cindy': require('../../assets/bot-presets/cindy.webp'),
  'cindy://avatar/preset/dash': require('../../assets/bot-presets/dash.webp'),
  'cindy://avatar/preset/lizi': require('../../assets/bot-presets/lizi.webp'),
};

export const HomeBuddyAvatarRefreshContext = createContext(0);

const MAX_MEMORY_AVATARS = 256;
interface AvatarRead {
  failedFile: string | null;
  task: Promise<string | null>;
  subscribers: Set<(uri: string) => void>;
  latestUri: string | null;
}

const resolvedAvatarUriCache = new Map<string, string>();
const inflightAvatarReads = new Map<string, AvatarRead>();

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
  imageUrl: explicitImageUrl,
  deviceId,
  online,
}: {
  avatar?: RemoteResourceAvatar;
  imageUrl?: string | null;
  deviceId: string;
  online: boolean;
}): {
  uri: string | null;
  onImageError: () => void;
} {
  const homeAvatarRefreshKey = useContext(HomeBuddyAvatarRefreshContext);
  const auth = useAuth();
  const { invoke } = useDeviceLinkActions();
  const value = avatar?.value || '';
  const imageUrl = explicitImageUrl || botGroupPictureUrl(value);
  const refreshKey = !imageUrl && avatar?.kind === 'media' && online ? homeAvatarRefreshKey : 0;
  const realm = getActiveMobileSessionRealm();
  const owner = JSON.stringify([realm, auth.user?.id ?? '']);
  const identity = JSON.stringify([imageUrl ? '' : deviceId, imageUrl || value]);
  const binding = JSON.stringify([owner, auth.accountGeneration, identity]);
  const request = JSON.stringify([binding, online]);
  const [failure, setFailure] = useState<{ request: string; file: string | null; terminalUri: string | null } | null>(null);
  if (failure && failure.request !== request) setFailure(null);
  const currentFailure = failure?.request === request ? failure : null;
  const failedFile = currentFailure?.file ?? null;
  const [image, setImage] = useState<{ request: string; failedFile: string | null; uri: string } | null>(null);
  const resolvedUri = image?.request === request && image.failedFile === failedFile ? image.uri
    : !failedFile ? resolvedAvatarUriCache.get(binding) ?? null : null;
  const uri = resolvedUri === currentFailure?.terminalUri ? null : resolvedUri;
  const rendered = { request, failedFile, uri, terminalUri: currentFailure?.terminalUri };
  const current = useRef(rendered);
  current.current = rendered;

  const readAvatar = useCallback((manualRetryOnly: boolean) => {
    let cancelled = false;
    if (!imageUrl && avatar?.kind !== 'media') return;
    const memHit = !failedFile && resolvedAvatarUriCache.get(binding);
    if (memHit) {
      setImage({ request, failedFile, uri: memHit });
      return;
    }
    const active = () =>
      !cancelled && current.current.request === request && current.current.failedFile === failedFile
      && getActiveMobileSessionRealm() === realm;
    let entry = inflightAvatarReads.get(request);
    if (manualRetryOnly && !entry && (current.current.uri || current.current.terminalUri)) return;
    if (!entry || (failedFile && entry.failedFile !== failedFile)) {
      const ownerSnapshot = getMobileAuthOwner();
      const subscribers = new Set<(uri: string) => void>();
      const newEntry: AvatarRead = {
        failedFile,
        task: Promise.resolve(null),
        subscribers,
        latestUri: null,
      };
      const stillOwned = () =>
        inflightAvatarReads.get(request) === newEntry
        && isMobileAuthOwnerCurrent(ownerSnapshot) && getActiveMobileSessionRealm() === realm;
      const emitUri = (uri: string) => {
        if (!stillOwned()) return;
        newEntry.latestUri = uri;
        for (const fn of subscribers) fn(uri);
      };
      const task = Promise.resolve().then(async (): Promise<string | null> => {
        const cache = auth.user?.id ? await createPeerFileCache(owner).catch(() => null) : null;
        if (!stillOwned()) return null;
        const hit = await cache?.lookupAvatar(identity).catch(() => null);
        if (!stillOwned()) return null;
        if (hit && hit.uri !== failedFile) {
          rememberResolvedAvatar(binding, hit.uri);
          emitUri(hit.uri);
          return hit.uri;
        }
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
      })
        .catch(() => null)
        .finally(() => {
          if (inflightAvatarReads.get(request)?.task === task) {
            inflightAvatarReads.delete(request);
          }
        });
      newEntry.task = task;
      entry = newEntry;
      inflightAvatarReads.set(request, entry);
    } else if (entry.latestUri) {
      setImage({ request, failedFile, uri: entry.latestUri });
    }
    const onUri = (resolvedUri: string) => {
      if (active()) setImage({ request, failedFile, uri: resolvedUri });
    };
    entry.subscribers.add(onUri);
    void entry.task.then((resolvedUri) => {
      if (resolvedUri) onUri(resolvedUri);
    });
    return () => {
      cancelled = true;
      entry?.subscribers.delete(onUri);
    };
  }, [auth.apiFetch, auth.user?.id, avatar?.kind, binding, deviceId, failedFile, identity, imageUrl, invoke, online, owner, realm, request, value]);
  const previousRead = useRef<{ read: typeof readAvatar; refreshKey: number } | null>(null);
  useEffect(() => {
    const previous = previousRead.current;
    previousRead.current = { read: readAvatar, refreshKey };
    return readAvatar(previous?.read === readAvatar && previous.refreshKey !== refreshKey);
  }, [readAvatar, refreshKey]);

  return {
    uri,
    onImageError: () => {
      if (!uri || current.current.request !== request || current.current.failedFile !== failedFile || current.current.uri !== uri) return;
      if (resolvedAvatarUriCache.get(binding) === uri) resolvedAvatarUriCache.delete(binding);
      setFailure(uri.startsWith('file://') && !failedFile
        ? { request, file: uri, terminalUri: null }
        : { request, file: failedFile, terminalUri: uri });
    },
  };
}

export function RemoteCompanionAvatar({ avatar, imageUrl, deviceId, name, online, size = 40, framed = false }: { avatar?: RemoteResourceAvatar; imageUrl?: string | null; deviceId: string; name: string; online: boolean; size?: number; framed?: boolean }) {
  const { colors } = useTheme();
  const value = avatar?.value || '';
  const { uri, onImageError } = useCachedRemoteAvatarUri({ avatar, imageUrl, deviceId, online });
  const [failedPreset, setFailedPreset] = useState<string | null>(null);
  useEffect(() => { setFailedPreset(null); }, [value, online]);
  const preset = !imageUrl && presets[value];
  const source = preset ? (failedPreset !== value ? preset : null) : uri ? { uri } : null;
  if (source) {
    return (
      <Image
        source={source}
        onError={preset ? () => setFailedPreset(value) : onImageError}
        style={[styles.image, { width: size, height: size }]}
      />
    );
  }
  const glyph = avatar?.kind === 'emoji' && !botGroupPictureUrl(value) ? value : avatar?.fallbackText || Array.from(name)[0];
  if (!framed) return <Text style={{ color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body }}>{glyph}</Text>;
  return <View style={[styles.frame, { width: size, height: size, backgroundColor: colors.surfaceChip }]}>
    <Text style={{ color: colors.textPrimary, fontSize: Math.round(size / 2), lineHeight: Math.round(size * 0.7) }}>{glyph}</Text>
  </View>;
}
const styles = StyleSheet.create({
  image: { width: 40, height: 40, borderRadius: radius.pill },
  frame: { alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill, overflow: 'hidden' },
});
