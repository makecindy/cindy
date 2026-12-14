import { useEffect, useState } from 'react';

import type { ModelAccessStatus } from '../../shared/modelAccess';

const IDLE: ModelAccessStatus = {
  state: 'idle',
  source: null,
  endpoint: null,
  accountTier: null,
};

export function useModelAccessStatus(): ModelAccessStatus {
  const [status, setStatus] = useState<ModelAccessStatus>(IDLE);

  useEffect(() => {
    const api = window.electronAPI?.modelAccess;
    if (!api?.getStatus || !api.onStatusChange) return;

    let cancelled = false;
    void api
      .getStatus()
      .then((s) => {
        if (!cancelled) setStatus(s);
      })
      .catch(() => undefined);
    const unsubscribe = api.onStatusChange((s) => setStatus(s));
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return status;
}
