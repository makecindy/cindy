import { useCallback, useEffect, useRef, useState } from 'react';
import type { ImportJobView } from '../../shared/sessionImport';

type AcceptJob = (view: ImportJobView, source: 'progress' | 'status') => boolean;

function applyProgress(current: ImportJobView | undefined, next: ImportJobView) {
  return current && current.status !== 'running' && next.status === 'running' ? current : next;
}

export function useSessionImportJob(acceptJob: AcceptJob) {
  const [job, setJob] = useState<ImportJobView | null>(null);
  const pending = useRef<{ starting: boolean; events: Map<string, ImportJobView> } | null>(null);

  useEffect(() => {
    const off = window.electronAPI?.localDb?.sessionImport?.onProgress?.((view) => {
      const read = pending.current;
      if (read) {
        read.events.set(view.requestId, applyProgress(read.events.get(view.requestId), view));
        if (read.starting) return;
      }
      setJob(current => {
        if (!current) return acceptJob(view, 'progress') ? view : null;
        return current.requestId === view.requestId ? applyProgress(current, view) : current;
      });
    });
    return () => {
      pending.current = null;
      off?.();
    };
  }, [acceptJob]);

  const load = useCallback(async (request: { keys: string[] } | { signal?: AbortSignal; restoreLatest?: boolean } = {}) => {
    const starting = 'keys' in request;
    if (!starting && pending.current?.starting) return;
    const read = { starting, events: new Map<string, ImportJobView>() };
    pending.current = read;
    try {
      const api = window.electronAPI.localDb.sessionImport;
      const snapshot = starting ? await api.start(request.keys) : await api.status?.();
      if (!snapshot || pending.current !== read || (!starting && request.signal?.aborted)) return;
      const latest = read.events.get(snapshot.requestId);
      const view = latest ? applyProgress(snapshot, latest) : snapshot;
      setJob(current => {
        if (starting) return view;
        if (!current) return acceptJob(view, 'status') ? view : null;
        // An older background job can report progress before Settings restores the latest job.
        if (request.restoreLatest && current.requestId !== view.requestId && view.startedAt > current.startedAt
          && acceptJob(view, 'status')) return view;
        return current.requestId === view.requestId ? applyProgress(current, view) : current;
      });
    } finally {
      if (pending.current === read) pending.current = null;
    }
  }, [acceptJob]);

  const clear = useCallback(() => {
    if (pending.current && !pending.current.starting) pending.current = null;
    setJob(null);
  }, []);

  return { job, load, clear };
}
