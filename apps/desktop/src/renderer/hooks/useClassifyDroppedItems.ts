import { useLayoutEffect, useRef } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { trackPendingDraftAttachment } from '@/lib/composerDraftStore';
import { classifyUnclassifiedDroppedItems, type DroppedFileItems } from '@/lib/fileDrop';

interface DropTarget {
  draftKey?: string;
  sessionId?: string | null;
  deviceId?: string | null;
  remoteHostId?: string | null;
  queueId?: string | null;
}

export function useClassifyDroppedItems({ draftKey, sessionId, deviceId, remoteHostId, queueId }: DropTarget) {
  const pending = useRef(new Set<() => void>());
  useLayoutEffect(() => {
    const drops = pending.current;
    return () => {
      for (const release of drops) release();
      drops.clear();
    };
  }, [draftKey, sessionId, deviceId, remoteHostId, queueId]);

  return async (
    files: readonly File[],
    attach: (items: Pick<DroppedFileItems, 'files' | 'directories'>) => void,
  ) => {
    const owner = getDataOwnerGeneration();
    const draft = draftKey ? trackPendingDraftAttachment(draftKey) : undefined;
    const release = () => draft?.release();
    pending.current.add(release);
    try {
      const items = await classifyUnclassifiedDroppedItems(files, {
        getFilePath: (file) => window.electronAPI.getFilePath(file),
        classifyPath: (path) => window.electronAPI.localDb.sessionShare.classifyPath({ path }),
      });
      if (!pending.current.has(release) || !isDataOwnerGenerationCurrent(owner)) return;
      if (draft && draft.destination() !== draftKey) return;
      attach(items);
    } finally {
      if (pending.current.delete(release)) release();
    }
  };
}
