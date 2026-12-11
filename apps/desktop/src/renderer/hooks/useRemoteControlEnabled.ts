import { useEffect, useState } from 'react';

export function useRemoteControlEnabled(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    let seq = 0;
    const read = () => {
      const current = ++seq;
      void Promise.resolve()
        .then(() => window.electronAPI.deviceLink.getState())
        .then((state) => {
          if (!cancelled && current === seq) setEnabled(state.remoteControlEnabled);
        })
        .catch(() => {
          if (!cancelled && current === seq) setEnabled(false);
        });
    };
    read();
    const deviceLink = (window as Partial<Window>).electronAPI?.deviceLink;
    const offStatus = deviceLink?.onStatusChanged?.(() => read());
    const offOwnership = deviceLink?.onOwnershipChanged?.(() => read());
    const onVisible = () => {
      if (document.visibilityState === 'visible') read();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', read);
    return () => {
      cancelled = true;
      offStatus?.();
      offOwnership?.();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', read);
    };
  }, []);
  return enabled;
}
