import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceShareSnapshot, DeviceShareUnread, DeviceShareView } from '../../../shared/deviceShare';

const changed = new EventTarget();
export function notifyDeviceSharesChanged() {
  changed.dispatchEvent(new Event('change'));
}

function withUnread(shares: DeviceShareView[], unread?: DeviceShareUnread, last: DeviceShareView[] = []) {
  if (!unread) return shares;
  return [...shares, ...last.filter(({ shareId }) =>
    (unread === true || unread.includes(shareId)) && !shares.some(share => share.shareId === shareId))];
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
      const list = snapshot ? { shares: snapshot.received, unread: snapshot.unread?.received } : await api.received();
      if (current !== request.current) return;
      const keepLast = !outdated.current;
      outdated.current = false;
      setState(state => {
        const last = keepLast && state?.generation === generation ? state : undefined;
        const received = withUnread(list.shares, list.unread, last?.received);
        return {
          generation, received,
          ...(snapshot ? { snapshot: { ...snapshot, received,
            owned: withUnread(snapshot.owned, snapshot.unread?.owned, last?.snapshot?.owned) } } : {}),
          ...(snapshot?.unread || list.unread ? { failed: true } : {}),
        };
      });
    } catch {
      if (current !== request.current) return;
      const keepLast = !outdated.current;
      setState(last => keepLast && last?.generation === generation ? { ...last, failed: true } : { generation, failed: true });
    }
  }, [generation, enabled, settings]);
  const refreshAfterFailedRevoke = useCallback(async (shareId: string) => {
    setState(last => last?.snapshot ? { ...last, snapshot: { ...last.snapshot,
      owned: last.snapshot.owned.map(share => share.shareId === shareId ? { ...share, policy: undefined } : share) } } : last);
    await refresh();
  }, [refresh]);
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
  return { ...(enabled && state?.generation === generation ? state : {}), refresh, refreshAfterFailedRevoke };
}
