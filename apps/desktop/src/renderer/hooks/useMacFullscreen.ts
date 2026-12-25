import { useEffect, useState } from 'react';

export function useMacFullscreen(): { isMac: boolean; isFullscreen: boolean } {
  const isMac = window.electronAPI?.platform === 'darwin';
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!isMac) return;
    let cancelled = false;
    const api = window.electronAPI;
    if (typeof api?.getFullscreenState === 'function') {
      void api.getFullscreenState().then((fs) => {
        if (!cancelled) setIsFullscreen(fs);
      });
    }
    const unsub =
      typeof api?.onFullscreenChange === 'function'
        ? api.onFullscreenChange((fs: boolean) => setIsFullscreen(fs))
        : undefined;
    return () => {
      cancelled = true;
      if (typeof unsub === 'function') unsub();
    };
  }, [isMac]);

  return { isMac, isFullscreen };
}
