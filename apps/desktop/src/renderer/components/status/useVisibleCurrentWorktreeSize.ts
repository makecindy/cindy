import { useEffect, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { WorktreeCurrentSize } from '../../../shared/worktreeWorkspaceClutter';
import { withOlderHostFallback } from '@/lib/worktreeStorageReads';
import { useWorktreeStorageVisibility } from '@/hooks/useWorktreeStorageVisibility';

const CURRENT_WORKTREE_VISIBILITY_DELAY_MS = 2500;

export function useVisibleCurrentWorktreeSize(sessionId: string | null, worktreePath: string | null) {
  const visible = useWorktreeStorageVisibility();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner.dataOwnerId, owner.generation, sessionId, worktreePath]);
  const [result, setResult] = useState<{ key: string; size: WorktreeCurrentSize } | null>(null);

  const [measuringKey, setMeasuringKey] = useState<string | null>(null);

  useEffect(() => {
    setResult(previous => previous?.key === key ? previous : null);
    const preferred = window.electronAPI?.worktreeCurrentSizeV2;
    const legacy = window.electronAPI?.worktreeCurrentSize;
    let activeRead = preferred ?? legacy;
    if (!worktreePath || !visible || !sessionId || !activeRead) return;
    const request = { sessionId, viewId: crypto.randomUUID() };
    let pending = false;
    let active = true;
    const timer = window.setTimeout(() => {
      pending = true;
      setMeasuringKey(key);
      void withOlderHostFallback<WorktreeCurrentSize | null>(
        preferred && (() => preferred(request)),
        () => {
          if (!active || !legacy || !isDataOwnerGenerationCurrent(owner)) return Promise.resolve(null);
          activeRead = legacy;
          return legacy(request);
        },
      ).then(size => {
        if (!active || !isDataOwnerGenerationCurrent(owner)) return;
        setResult(previous => {
          if (!size) return null;
          return previous?.key === key && previous.size.measuredAt > size.measuredAt ? previous : { key, size };
        });
      }).catch(() => {}).finally(() => {
        pending = false;
        if (active && isDataOwnerGenerationCurrent(owner)) setMeasuringKey(null);
      });
    }, CURRENT_WORKTREE_VISIBILITY_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (pending) {
        setMeasuringKey(previous => previous === key ? null : previous);
        void activeRead?.({ ...request, cancel: true }).catch(() => {});
      }
    };
  }, [key, owner, sessionId, visible, worktreePath]);

  return {
    size: result?.key === key ? result.size : null,
    measuring: visible && measuringKey === key,
  };
}
