import { useCallback, useMemo, useState } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import { computeSessionSearchView } from '../lib/sessionSearch';

export interface UseSessionSearchReturn {
  isOpen: boolean;
  query: string;
  open: () => void;
  close: () => void;
  setQuery: (v: string) => void;
  filtered: readonly Session[];
  matchMap: ReadonlyMap<string, readonly number[]>;
  isFiltering: boolean;
}

export function useSessionSearch(sessions: readonly Session[]): UseSessionSearchReturn {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQueryState] = useState('');

  const view = useMemo(
    () => computeSessionSearchView(sessions, query),
    [sessions, query],
  );

  const open = useCallback(() => {
    setIsOpen(true);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    setQueryState('');
  }, []);

  const setQuery = useCallback((v: string) => {
    setQueryState(v);
  }, []);

  return {
    isOpen,
    query,
    open,
    close,
    setQuery,
    filtered: view.filtered,
    matchMap: view.matchMap,
    isFiltering: view.isFiltering,
  };
}
