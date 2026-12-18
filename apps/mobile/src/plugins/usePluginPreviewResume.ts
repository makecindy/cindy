import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { AppState, AppStateStatus } from 'react-native';
import native from '../../modules/cindy-html-preview/src/CindyHtmlPreviewModule';

const RESUME_TIMEOUT_MS = 10_000;

export function canPausePreview(state: typeof AppState.currentState) {
  return state === 'inactive' || (state === 'background' && native?.retainsPreviewOnBackground === true);
}

export function usePluginPreviewResume(id: string | undefined, expire: () => void) {
  const [suspended, setSuspended] = useState<string>();
  const [resuming, setResuming] = useState(false);
  const waiters = useRef<{ resolve(): void; reject(error: Error): void }[]>([]);
  const reconnecting = !!id && suspended === id;
  const pending = useRef(reconnecting);
  pending.current = reconnecting;
  const settle = (error?: Error) => {
    const list = waiters.current;
    waiters.current = [];
    for (const waiter of list) error ? waiter.reject(error) : waiter.resolve();
  };
  const onTimeout = useEffectEvent(() => {
    settle(new Error('PLUGIN_PAGE_CLOSED'));
    expire();
  });
  const onAppState = useEffectEvent((state: AppStateStatus) => {
    if (state === 'background' && native?.retainsPreviewOnBackground && id) {
      setSuspended(id);
      setResuming(false);
    } else if (state === 'active' && id) {
      setResuming(true);
    }
  });
  useEffect(() => {
    if (!suspended) return;
    if (suspended !== id) {
      setSuspended(undefined);
      return;
    }
    if (!resuming) return;
    const timer = setTimeout(onTimeout, RESUME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [id, resuming, suspended]);
  useEffect(() => {
    if (!reconnecting) settle();
  }, [reconnecting]);
  useEffect(() => () => settle(new Error('PLUGIN_PAGE_CLOSED')), []);
  const onReceipt = useEffectEvent(() => setSuspended(undefined));
  // Reads issued while the desktop is still confirming the retained page wait for that receipt
  // (or the resume timeout) instead of failing the live preview.
  const confirmed = useCallback(() => pending.current
    ? new Promise<void>((resolve, reject) => { waiters.current.push({ resolve, reject }); })
    : Promise.resolve(), []);
  return { onAppState, onReceipt, reconnecting, confirmed };
}
