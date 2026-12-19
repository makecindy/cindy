import { useEffect, useState } from 'react';
import type { WebviewTag } from 'electron';

import { isWindowMinimizedOrHidden } from '@/lib/hiddenAnimationGate';

const pageAudio = new WeakMap<WebviewTag, ReturnType<typeof createPageAudioBinding>>();

function createPageAudioBinding(webview: WebviewTag) {
  let visibleHosts = 0;
  let mutedBefore: boolean | undefined;

  const sync = () => {
    try {
      if (visibleHosts === 0 && mutedBefore === undefined) {
        const muted = webview.isAudioMuted();
        webview.setAudioMuted(true);
        mutedBefore = muted;
      } else if (visibleHosts > 0 && mutedBefore !== undefined) {
        webview.setAudioMuted(mutedBefore);
        mutedBefore = undefined;
      }
      webview.removeEventListener('dom-ready', sync);
    } catch {
      webview.addEventListener('dom-ready', sync);
    }
  };

  return (visible: boolean) => {
    if (visible) visibleHosts++;
    sync();
    if (!visible) return;
    return () => {
      visibleHosts--;
      sync();
    };
  };
}

export function useHiddenPageAudioMute(webview: WebviewTag | null, tabVisible: boolean): void {
  const [windowHidden, setWindowHidden] = useState(() => isWindowMinimizedOrHidden());

  useEffect(() => window.electronAPI?.onWindowHiddenChange?.((hidden, physicalHidden = hidden) => setWindowHidden(physicalHidden)), []);

  const visible = tabVisible && !windowHidden;

  useEffect(() => {
    if (!webview) return;
    let bind = pageAudio.get(webview);
    if (!bind) {
      bind = createPageAudioBinding(webview);
      pageAudio.set(webview, bind);
    }
    return bind(visible);
  }, [webview, visible]);
}
