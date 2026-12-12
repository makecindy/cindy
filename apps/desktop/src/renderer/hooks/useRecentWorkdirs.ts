import { useEffect, useRef, useState } from 'react';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  recentWorkdirsStore,
  type RecentWorkdirEntry,
} from '@/lib/recentWorkdirsStore';

export interface UseRecentWorkdirsReturn {
  entries: RecentWorkdirEntry[];
  isLoading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

export function useRecentWorkdirs(): UseRecentWorkdirsReturn {
  const [snapshot, setSnapshot] = useState<RecentWorkdirEntry[] | null>(() =>
    recentWorkdirsStore.get(),
  );
  const [isLoading, setIsLoading] = useState<boolean>(snapshot === null);
  const [error, setError] = useState<Error | null>(null);
  const hasAnySnapshotRef = useRef(snapshot !== null);
  hasAnySnapshotRef.current = snapshot !== null;

  useEffect(() => {
    const cached = recentWorkdirsStore.get();
    if (cached !== null) {
      setSnapshot(cached);
      setIsLoading(false);
      setError(null);
    } else if (!hasAnySnapshotRef.current) {
      setIsLoading(true);
    }

    const unsub = recentWorkdirsStore.subscribe(() => {
      const next = recentWorkdirsStore.get();
      setSnapshot(next);
      setIsLoading(next === null);
      if (next === null && getDataOwnerGeneration().dataOwnerId !== null) {
        void recentWorkdirsStore
          .ensure()
          .then(() => setError(null))
          .catch((e: unknown) => {
            setError(e instanceof Error ? e : new Error(String(e)));
            setIsLoading(false);
          });
      }
    });

    if (recentWorkdirsStore.get() === null) {
      recentWorkdirsStore
        .ensure()
        .then(() => setError(null))
        .catch((e: unknown) => {
          setError(e instanceof Error ? e : new Error(String(e)));
          setIsLoading(false);
        });
    }
    return unsub;
  }, []);

  return {
    entries: snapshot ?? [],
    isLoading,
    error,
    refresh: () => recentWorkdirsStore.forceRefresh().then(() => undefined),
  };
}
