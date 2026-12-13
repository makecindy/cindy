import { useCallback, useEffect, useState } from 'react';
import { extractIpcError } from '../../utils/ipcError';

export function useImageLoadFailure(src: string | undefined, streaming = false) {
  const [failure, setFailure] = useState<{
    src: string | undefined;
    missing: boolean;
    readable?: boolean;
  } | null>(null);
  const current = failure?.src === src ? failure : null;
  const onError = useCallback(() => setFailure({ src, missing: false }), [src]);
  const retry = useCallback(() => setFailure(null), []);
  useEffect(() => {
    if (!streaming) setFailure(null);
  }, [src, streaming]);
  useEffect(() => {
    if (!current || streaming) return;
    const retry = () => setFailure(null);
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    let cancelled = false;
    if (src?.startsWith('cindy-media://') || src?.startsWith('xdt-image://')) {
      void window.electronAPI?.readCachedImageAsBase64({ url: src }).then(
        () => {
          if (!cancelled) {
            setFailure((previous) => previous?.src === src ? { ...previous, readable: true } : previous);
          }
        },
        (error: unknown) => {
          if (!cancelled && extractIpcError(error)?.code === 'NOT_FOUND') {
            setFailure({ src, missing: true });
          }
        },
      );
    }
    return () => {
      cancelled = true;
      window.removeEventListener('focus', retry);
      window.removeEventListener('online', retry);
    };
  }, [src, streaming, current !== null]);
  const isRemote = typeof src === 'string' && src.startsWith('cindy-remote-media://');
  return {
    onError,
    retry,
    canRetry: !streaming && current !== null && !current.missing && (isRemote || current.readable === true),
    status: !current ? null : streaming ? 'loading' : current.missing ? 'missing' : 'unavailable',
  } as const;
}
