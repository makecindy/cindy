import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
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
  const inactive = useRef(false);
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
    if (state === 'inactive' && id) {
      inactive.current = true;
    } else if (state === 'background' && native?.retainsPreviewOnBackground && id) {
      inactive.current = false;
      pending.current = true;
      setSuspended(id);
      setResuming(false);
    } else if (state === 'active' && id) {
      inactive.current = false;
      if (pending.current) setResuming(true);
      else settle();
    } else if (state !== 'active') {
      inactive.current = false;
    }
  });
  useEffect(() => {
    if (!id) {
      inactive.current = false;
      settle(new Error('PLUGIN_PAGE_CLOSED'));
    }
  }, [id]);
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
  const confirmed = useCallback(async (signal?: AbortSignal) => {
    const closed = () => new Error('PLUGIN_PAGE_CLOSED');
    if (signal?.aborted) throw closed();
    if (!pending.current && !inactive.current && AppState.currentState !== 'inactive') return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => { signal?.removeEventListener('abort', abort); resolve(); },
        reject: (error: Error) => { signal?.removeEventListener('abort', abort); reject(error); },
      };
      const abort = () => {
        waiters.current = waiters.current.filter(item => item !== waiter);
        reject(closed());
      };
      signal?.addEventListener('abort', abort, { once: true });
      waiters.current.push(waiter);
    });
    if (signal?.aborted) throw closed();
  }, []);
  const retaining = useCallback(() => pending.current || canPausePreview(AppState.currentState), []);
  return { onAppState, onReceipt, reconnecting, confirmed, retaining };
}
