import { useCallback, useEffect, useState } from 'react';
import { isRemoteMediaUrl } from '../../shared/remoteMediaUrl';

export const REMOTE_MEDIA_RETRY_MAX = 3;
export const REMOTE_MEDIA_RETRY_BASE_MS = 2000;

export function useRemoteMediaErrorRetry(src: string, enabled = true): {
  errored: boolean;
  onLoadError: () => void;
  retry: () => void;
} {
  const [errored, setErrored] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  useEffect(() => {
    setErrored(false);
    setRetryCount(0);
  }, [src]);
  useEffect(() => {
    if (enabled) {
      setErrored(false);
      setRetryCount(0);
    }
  }, [enabled]);
  const retry = useCallback(() => {
    setErrored(false);
    setRetryCount(0);
  }, []);
  const onLoadError = useCallback(() => {
    setErrored(true);
  }, []);
  useEffect(() => {
    if (!errored || !enabled || !isRemoteMediaUrl(src)) return;
    const onReconnect = () => {
      setErrored(false);
      setRetryCount(0);
    };
    window.addEventListener('focus', onReconnect);
    window.addEventListener('online', onReconnect);
    return () => {
      window.removeEventListener('focus', onReconnect);
      window.removeEventListener('online', onReconnect);
    };
  }, [errored, enabled, src]);
  useEffect(() => {
    if (!errored || !enabled || retryCount >= REMOTE_MEDIA_RETRY_MAX || !isRemoteMediaUrl(src)) {
      return;
    }
    const timer = setTimeout(() => {
      setRetryCount((count) => count + 1);
      setErrored(false);
    }, REMOTE_MEDIA_RETRY_BASE_MS * 2 ** retryCount);
    return () => clearTimeout(timer);
  }, [errored, enabled, retryCount, src]);
  return { errored, onLoadError, retry };
}
