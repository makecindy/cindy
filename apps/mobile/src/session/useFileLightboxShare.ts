import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import type { ImageLightboxProps } from './ImageLightbox';

type ShareImage = NonNullable<ImageLightboxProps['onShareImage']>;

export function useFileLightboxShare(
  gallery: object | null,
  share: (signal: AbortSignal, ...args: Parameters<ShareImage>) => Promise<void>,
  source: readonly [
    accountGeneration: number, deviceId: string, sessionId: string, workdir: string, path: string | undefined,
  ],
) {
  const scope = gallery ? JSON.stringify(source) : '';
  const active = useRef<{ gallery: object; scope: string; controller: AbortController } | null>(null);
  const cancelShare = useCallback(() => {
    const previous = active.current;
    active.current = null;
    previous?.controller.abort();
  }, []);

  useFocusEffect(useCallback(() => {
    if (!gallery) return;
    active.current = { gallery, scope, controller: new AbortController() };
    return cancelShare;
  }, [cancelShare, gallery, scope]));

  const onShareImage = useCallback<ShareImage>((...args) => {
    const current = active.current;
    if (!current || current.gallery !== gallery || current.scope !== scope) return;
    return share(current.controller.signal, ...args);
  }, [gallery, scope, share]);
  return { cancelShare, onShareImage };
}
