/**
 * One piece of remote data with a single owner (MagicLizi / Greptile review on #14405): the owner
 * holds the data, whether a read is running and whether the last read failed, starts every read
 * and recovers a failure. Everyone else only reads these, never keeps a copy of their own, so a
 * read finishing or recovering is seen everywhere at once.
 *
 * - A read clears the failure and marks itself running when it starts; while it runs, recovery
 *   signals do nothing.
 * - Only the latest read is accepted (request generation); an older answer is dropped.
 * - A failed read reads again once when the page recovers (useRecoverWhenShown: back online, back
 *   in front, the window shown again, only while shown) — but only while the data is `needed`
 *   (#14405 Greptile r4751270793). Not needed, the failure stays and nothing is read; needed again,
 *   the consumer's first-read / retry handles it and the next recovery signal applies again. Every
 *   owner says when it needs its data. No cache, polling or retry loop.
 * - Data from an earlier read stays while a new one runs or after it fails.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRecoverWhenShown } from './useRecoverWhenShown';

export type OwnedReadStatus = 'idle' | 'loading' | 'ready' | 'failed';

export interface OwnedRead<T> {
  data: T | null;
  /** `idle`: never read yet, so a consumer that needs the data may ask for the first read. */
  status: OwnedReadStatus;
  /** Starts a read (the first one, a refresh or a retry); a running one is superseded. */
  load: () => void;
}

export function useOwnedRead<T>(read: () => Promise<T>, shown: boolean, needed: boolean): OwnedRead<T> {
  const [state, setState] = useState<{ data: T | null; status: OwnedReadStatus }>({ data: null, status: 'idle' });
  const latestRead = useRef(read);
  latestRead.current = read;
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    // StrictMode runs effects twice; mark mounted again each time.
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);

  const load = useCallback(() => {
    const id = ++generation.current;
    setState((current) => ({ data: current.data, status: 'loading' }));
    latestRead.current().then(
      (data) => {
        if (mounted.current && generation.current === id) setState({ data, status: 'ready' });
      },
      () => {
        if (mounted.current && generation.current === id) setState((current) => ({ data: current.data, status: 'failed' }));
      },
    );
  }, []);

  useRecoverWhenShown(state.status === 'failed' && needed, shown, load);
  return { data: state.data, status: state.status, load };
}
