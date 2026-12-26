import { isWindowHidden } from '@/lib/hiddenAnimationGate';

export interface WindowShownWatch {
  shown(): boolean;
  dispose(): void;
}

export function watchWindowShown(onChange: () => void): WindowShownWatch {
  let windowHidden = isWindowHidden();
  let initialized = false;
  const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
    windowHidden = hidden;
    if (initialized) onChange();
  });
  document.addEventListener('visibilitychange', onChange);
  initialized = true;
  return {
    shown: () => document.visibilityState === 'visible' && !windowHidden,
    dispose: () => {
      offHidden?.();
      document.removeEventListener('visibilitychange', onChange);
    },
  };
}
