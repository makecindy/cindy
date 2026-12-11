import { useEffect, useState } from 'react';
import { isRemoteMediaUrl } from '../../shared/remoteMediaUrl';

export const REMOTE_MEDIA_RETRY_MAX = 3;
export const REMOTE_MEDIA_RETRY_BASE_MS = 2000;

export function useRemoteMediaErrorRetry(src: string): {
  errored: boolean;
  onLoadError: () => void;
} {
  const [errored, setErrored] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  useEffect(() => {
    setErrored(false);
    setRetryCount(0);
  }, [src]);
  useEffect(() => {
    if (!errored || retryCount >= REMOTE_MEDIA_RETRY_MAX || !isRemoteMediaUrl(src)) {
      return;
    }
    const timer = setTimeout(() => {
      setRetryCount((count) => count + 1);
      setErrored(false);
    }, REMOTE_MEDIA_RETRY_BASE_MS * 2 ** retryCount);
    return () => clearTimeout(timer);
  }, [errored, retryCount, src]);
  return { errored, onLoadError: () => setErrored(true) };
}
