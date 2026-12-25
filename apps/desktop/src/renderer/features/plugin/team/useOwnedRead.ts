import { useCallback, useEffect, useRef, useState } from 'react';

import { useRecoverWhenShown } from './useRecoverWhenShown';

export type OwnedReadStatus = 'idle' | 'loading' | 'ready' | 'failed';

export interface OwnedRead<T> {
  data: T | null;
  status: OwnedReadStatus;
  load: () => void;
}

export function useOwnedRead<T>(read: () => Promise<T>, shown: boolean, needed: boolean): OwnedRead<T> {
  const [state, setState] = useState<{ data: T | null; status: OwnedReadStatus }>({ data: null, status: 'idle' });
  const latestRead = useRef(read);
  latestRead.current = read;
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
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
