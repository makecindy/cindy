import { useCallback, useEffect, useState } from 'react';
import {
  isRemoteMediaUrl,
  nextRemoteMediaManualRetryToken,
} from '../../shared/remoteMediaUrl';

export const REMOTE_MEDIA_RETRY_MAX = 3;
export const REMOTE_MEDIA_RETRY_BASE_MS = 2000;

export function useRemoteMediaErrorRetry(src: string, enabled = true): {
  errored: boolean;
  onLoadError: () => void;
  retry: () => void;
  manualRetryToken: string | null;
} {
  const [errored, setErrored] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [manualRetryToken, setManualRetryToken] = useState<string | null>(null);
  useEffect(() => {
    setErrored(false);
    setRetryCount(0);
    setManualRetryToken(null);
  }, [src]);
  useEffect(() => {
    if (enabled) {
      setErrored(false);
      setRetryCount(0);
      setManualRetryToken(null);
    }
  }, [enabled]);
  const retry = useCallback(() => {
    setManualRetryToken(isRemoteMediaUrl(src) ? nextRemoteMediaManualRetryToken() : null);
    setErrored(false);
    setRetryCount(0);
  }, [src]);
  const onLoadError = useCallback(() => {
    setErrored(true);
    setManualRetryToken(null);
  }, []);
  useEffect(() => {
    if (!errored || !enabled || !isRemoteMediaUrl(src)) return;
    const onReconnect = () => {
      setErrored(false);
      setRetryCount(0);
      setManualRetryToken(null);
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
      setManualRetryToken(null);
    }, REMOTE_MEDIA_RETRY_BASE_MS * 2 ** retryCount);
    return () => clearTimeout(timer);
  }, [errored, enabled, retryCount, src]);
  return { errored, onLoadError, retry, manualRetryToken };
}
