import { useEffect, useState } from 'react';
import type { WebviewTag } from 'electron';

import { isWindowHidden } from '@/lib/hiddenAnimationGate';

export function useHiddenPageAudioMute(webview: WebviewTag | null, tabVisible: boolean): void {
  const [windowHidden, setWindowHidden] = useState(() => isWindowHidden());

  useEffect(() => window.electronAPI?.onWindowHiddenChange?.(setWindowHidden), []);

  const shouldMute = !tabVisible || windowHidden;

  useEffect(() => {
    if (!webview || !shouldMute) return;
    let mutedHere = false;
    let mutedBefore = false;
    const mute = () => {
      if (mutedHere) return;
      try {
        mutedBefore = webview.isAudioMuted();
        webview.setAudioMuted(true);
        mutedHere = true;
      } catch {
      }
    };
    mute();
    webview.addEventListener('dom-ready', mute);
    return () => {
      webview.removeEventListener('dom-ready', mute);
      if (!mutedHere) return;
      try {
        webview.setAudioMuted(mutedBefore);
      } catch {
      }
    };
  }, [webview, shouldMute]);
}
