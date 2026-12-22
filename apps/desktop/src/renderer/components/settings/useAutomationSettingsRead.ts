import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { createLogger } from '@/lib/logger';

const log = createLogger('AutomationSettingsRead');
const READ_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;
type ReadStatus = 'loading' | 'retrying' | 'error' | 'ready';

export function useAutomationSettingsRead<T>(name: string, load: () => Promise<T>) {
  const [state, setState] = useState<{
    owner: typeof load;
    value: T | null;
    status: ReadStatus;
  }>({ owner: load, value: null, status: 'loading' });
  const [revision, setRevision] = useState(0);
  const cancelRef = useRef<{ owner: typeof load; cancel: () => void } | null>(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      cancelled = true;
      generationRef.current += 1;
      inFlightRef.current = false;
      clearTimeout(timer);
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = undefined;
    };
    cancelRef.current = { owner: load, cancel };
    generationRef.current += 1;
    setState({ owner: load, value: null, status: 'loading' });

    const run = (isRetry: boolean) => {
      if (cancelled) return;
      const currentAttempt = ++attempt;
      inFlightRef.current = true;
      const fail = (error: unknown) => {
        if (cancelled || currentAttempt !== attempt) return;
        ++attempt;
        inFlightRef.current = false;
        clearTimeout(timer);
        log.warn('initial configuration read failed', { name, isRetry, error });
        setState({ owner: load, value: null, status: isRetry ? 'error' : 'retrying' });
        if (!isRetry) timer = setTimeout(() => run(true), RETRY_DELAY_MS);
      };
      timer = setTimeout(() => fail(new Error('SETTINGS_READ_TIMEOUT')), READ_TIMEOUT_MS);
      void Promise.resolve()
        .then(() => (cancelled ? null : load()))
        .then((value) => {
          if (cancelled || currentAttempt !== attempt) return;
          inFlightRef.current = false;
          clearTimeout(timer);
          setState({ owner: load, value, status: 'ready' });
        }, fail);
    };
    run(false);
    return () => {
      cancel();
      if (cancelRef.current?.cancel === cancel) cancelRef.current = null;
    };
  }, [load, name, revision]);

  const retry = useCallback(() => {
    if (cancelRef.current?.owner !== load) return;
    cancelRef.current.cancel();
    setState({ owner: load, value: null, status: 'loading' });
    setRevision((current) => current + 1);
  }, [load]);

  const refresh = useCallback(() => {
    if (cancelRef.current?.owner !== load || inFlightRef.current) return;
    const gen = ++generationRef.current;
    inFlightRef.current = true;
    let timedOut = false;
    clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      timedOut = true;
      refreshTimerRef.current = undefined;
      if (generationRef.current === gen) {
        inFlightRef.current = false;
      }
    }, READ_TIMEOUT_MS);

    let pending: Promise<T>;
    try {
      pending = Promise.resolve(load());
    } catch (error) {
      pending = Promise.reject(error);
    }

    void pending.then(
      (value) => {
        if (generationRef.current !== gen || timedOut) return;
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = undefined;
        inFlightRef.current = false;
        setState({ owner: load, value, status: 'ready' });
      },
      (error) => {
        if (generationRef.current !== gen || timedOut) return;
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = undefined;
        inFlightRef.current = false;
        log.warn('background configuration refresh failed', { name, error });
      },
    );
  }, [load, name]);

  const setValue = useCallback(
    (next: SetStateAction<T | null>) => {
      if (cancelRef.current?.owner !== load) return;
      cancelRef.current.cancel();
      setState((current) =>
        current.owner !== load
          ? current
          : {
              owner: load,
              value:
                typeof next === 'function'
                  ? (next as (previous: T | null) => T | null)(current.value)
                  : next,
              status: 'ready',
            },
      );
    },
    [load],
  );

  return {
    value: state.owner === load ? state.value : null,
    status: state.owner === load ? state.status : ('loading' as ReadStatus),
    setValue,
    retry,
    refresh,
  };
}
