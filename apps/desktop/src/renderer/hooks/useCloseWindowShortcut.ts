import { useEffect } from 'react';

import { useAppShortcut } from './useAppShortcut';

let shellOwnerCount = 0;

export function useCloseShortcutShellOwner(): void {
  useEffect(() => {
    shellOwnerCount += 1;
    return () => {
      shellOwnerCount -= 1;
    };
  }, []);
}

export function useCloseWindowFallbackShortcut(): void {
  useAppShortcut('close-tab-or-window', () => {
    if (shellOwnerCount > 0) return false;
    if (window.electronAPI?.platform !== 'darwin') return false;
    window.electronAPI.windowCloseSelf();
    return true;
  });
}
