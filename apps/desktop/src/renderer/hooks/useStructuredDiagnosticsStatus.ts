import { useEffect, useState } from 'react';

import type { StructuredDiagnosticsStatusPayload } from '../../shared/logUpload';

export function useStructuredDiagnosticsStatus(refreshKey: unknown): StructuredDiagnosticsStatusPayload | null {
  const [status, setStatus] = useState<StructuredDiagnosticsStatusPayload | null>(null);

  useEffect(() => {
    const api = window.electronAPI;
    if (typeof api?.getStructuredDiagnosticsStatus !== 'function') return undefined;
    let cancelled = false;
    let sawBroadcast = false;
    const unsubscribe = typeof api.onStructuredDiagnosticsStatusChange === 'function'
      ? api.onStructuredDiagnosticsStatusChange((next) => {
        if (cancelled) return;
        sawBroadcast = true;
        setStatus(next);
      })
      : () => undefined;
    void api.getStructuredDiagnosticsStatus().then(
      (next) => {
        if (!cancelled && !sawBroadcast) setStatus(next);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [refreshKey]);

  return status;
}
