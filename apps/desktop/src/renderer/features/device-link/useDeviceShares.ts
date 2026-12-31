import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceShareSnapshot, DeviceShareView } from '../../../shared/deviceShare';

const changed = new EventTarget();
export function notifyDeviceSharesChanged() {
  changed.dispatchEvent(new Event('change'));
}

export function useDeviceShares(generation: number, enabled = true, settings = false) {
  const request = useRef(0);
  const [state, setState] = useState<{ generation: number; snapshot?: DeviceShareSnapshot; received?: DeviceShareView[]; failed?: true }>();
  const refresh = useCallback(async () => {
    const api = window.electronAPI?.deviceShare;
    if (!api || !enabled) return;
    const current = ++request.current;
    try {
      const snapshot = settings ? await api.list() : undefined;
      const received = snapshot?.received ?? await api.received();
      if (current === request.current) setState({ generation, snapshot, received });
    } catch {
      if (current === request.current) setState({ generation, failed: true });
    }
  }, [generation, enabled, settings]);
  useEffect(() => {
    if (!enabled || !window.electronAPI?.deviceShare) return;
    void refresh();
    changed.addEventListener('change', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      request.current++;
      changed.removeEventListener('change', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh, enabled]);
  return { ...(enabled && state?.generation === generation ? state : {}), refresh };
}
