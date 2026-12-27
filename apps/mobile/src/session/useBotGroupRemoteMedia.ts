import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { createCachedRemoteMediaQueue, remoteMediaDiskSource } from './cachedRemoteMediaQueue';
import type { ResolveRemoteMediaFn } from './remoteMedia';

export function useBotGroupRemoteMedia(deviceId: string): ResolveRemoteMediaFn {
  const auth = useAuth();
  const { invoke } = useDeviceLinkActions();
  const depsRef = useRef({ apiFetch: auth.apiFetch, invoke, userId: auth.user?.id });
  useLayoutEffect(() => {
    depsRef.current = { apiFetch: auth.apiFetch, invoke, userId: auth.user?.id };
  }, [auth.apiFetch, auth.user?.id, invoke]);

  const cached = useMemo(() => createCachedRemoteMediaQueue(() => {
    const { apiFetch, invoke: send, userId } = depsRef.current;
    return {
      deviceId,
      apiFetch,
      fetchRemoteMedia: (url, options) => createMobileMakerTransport({ deviceId, invoke: send }).fetchRemoteMedia(url, options),
      diskSource: (url) => remoteMediaDiskSource(userId, deviceId, url),
    };
  }, { maxCacheBytes: 16 * 1024 * 1024 }), [deviceId]);

  useEffect(() => () => cached.releaseAll(), [cached]);

  return useCallback<ResolveRemoteMediaFn>((media, opts) => cached.queue.request(media, opts), [cached]);
}
