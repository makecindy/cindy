import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useWorktreeStorageVisibility } from '@/hooks/useWorktreeStorageVisibility';

const CURRENT_WORKTREE_VISIBILITY_DELAY_MS = 2500;

interface Size {
  bytes: number;
  measuredAt: number;
}

export function useVisibleCurrentWorktreeSize(sessionId: string | null, enabled: boolean) {
  const visible = useWorktreeStorageVisibility();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, sessionId]);
  const attemptedKey = useRef<string | null>(null);
  const [result, setResult] = useState<{ key: string; size: Size } | null>(null);

  useEffect(() => {
    if (attemptedKey.current !== key) attemptedKey.current = null;
    const read = window.electronAPI?.worktreeCurrentSize;
    if (!enabled || !visible || !sessionId || !read || attemptedKey.current === key) return;
    const request = { sessionId, viewId: crypto.randomUUID() };
    let pending = false;
    let active = true;
    const timer = window.setTimeout(() => {
      attemptedKey.current = key;
      pending = true;
      void read(request).then(size => {
        if (active && size && isDataOwnerGenerationCurrent(owner)) setResult({ key, size });
      }).catch(() => {}).finally(() => {
        pending = false;
      });
    }, CURRENT_WORKTREE_VISIBILITY_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (pending) void read({ ...request, cancel: true }).catch(() => {});
    };
  }, [enabled, key, owner, sessionId, visible]);

  return result?.key === key ? result.size : null;
}
