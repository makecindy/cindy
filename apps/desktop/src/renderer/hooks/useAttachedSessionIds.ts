import { useEffect, useState } from 'react';

const EMPTY: ReadonlySet<string> = new Set();

export function useAttachedSessionIds(): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(EMPTY);

  useEffect(() => {
    let cancelled = false;
    let revision = 0;

    const refresh = async () => {
      const request = ++revision;
      try {
        const r = await window.electronAPI.binding.listAttached();
        if (cancelled || request !== revision) return;
        setIds(new Set(r.sessionIds));
      } catch {
        if (cancelled || request !== revision) return;
        setIds(EMPTY);
      }
    };

    const unsubscribe = window.electronAPI.binding.onChanged((payload) => {
      if (payload && 'unavailable' in payload) {
        revision++;
        setIds(EMPTY);
        return;
      }
      void refresh();
    });
    void refresh();

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return ids;
}
