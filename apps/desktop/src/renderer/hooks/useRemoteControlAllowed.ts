import { useEffect, useState } from 'react';

export function useRemoteControlAllowed(): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let seq = 0;
    const read = () => {
      const current = ++seq;
      const api = (window as Partial<Window>).electronAPI;
      if (!api?.deviceLink?.getState) return;
      void api.deviceLink.getState()
        .then((link) => {
          if (!cancelled && current === seq) setAllowed(link.remoteControlEnabled === true);
        })
        .catch(() => {
          if (!cancelled && current === seq) setAllowed(false);
        });
    };
    read();
    const onVisible = () => {
      if (document.visibilityState === 'visible') read();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', read);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', read);
    };
  }, []);
  return allowed;
}
