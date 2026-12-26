import { useEffect, useState } from 'react';
import type { WebviewTag } from 'electron';

import { isWindowMinimizedOrHidden } from '@/lib/hiddenAnimationGate';
import { observeBrowserAudio } from '../../lib/browserWebviewAudio';

export function useHiddenPageAudioMute(webview: WebviewTag | null, tabVisible: boolean): void {
  const [windowHidden, setWindowHidden] = useState(() => isWindowMinimizedOrHidden());

  useEffect(() => window.electronAPI?.onWindowHiddenChange?.((hidden, physicalHidden = hidden) => setWindowHidden(physicalHidden)), []);

  const visible = tabVisible && !windowHidden;

  useEffect(() => {
    if (webview) return observeBrowserAudio(webview, visible);
  }, [webview, visible]);
}
