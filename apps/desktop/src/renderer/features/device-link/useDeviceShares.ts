import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceShareSnapshot, DeviceShareView } from '../../../shared/deviceShare';

const changed = new EventTarget();
export function notifyDeviceSharesChanged() {
  changed.dispatchEvent(new Event('change'));
}

export function useDeviceShares(generation: number, enabled = true, settings = false) {
  const request = useRef(0);
  const outdated = useRef(false);
  const [state, setState] = useState<{ generation: number; snapshot?: DeviceShareSnapshot; received?: DeviceShareView[]; failed?: true }>();
  const refresh = useCallback(async () => {
    const api = window.electronAPI?.deviceShare;
    if (!api || !enabled) return;
    const current = ++request.current;
    try {
      const snapshot = settings ? await api.list() : undefined;
      const received = snapshot?.received ?? await api.received();
      if (current !== request.current) return;
      outdated.current = false;
      setState({ generation, snapshot, received });
    } catch {
      if (current !== request.current) return;
      const keepLast = !outdated.current;
      setState(last => keepLast && last?.generation === generation ? { ...last, failed: true } : { generation, failed: true });
    }
  }, [generation, enabled, settings]);
  useEffect(() => {
    if (!enabled || !window.electronAPI?.deviceShare) return;
    const onChanged = () => {
      outdated.current = true;
      void refresh();
    };
    void refresh();
    changed.addEventListener('change', onChanged);
    window.addEventListener('focus', refresh);
    return () => {
      request.current++;
      changed.removeEventListener('change', onChanged);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh, enabled]);
  return { ...(enabled && state?.generation === generation ? state : {}), refresh };
}
