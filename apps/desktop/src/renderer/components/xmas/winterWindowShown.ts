import { isWindowHidden } from '@/lib/hiddenAnimationGate';

export interface WinterWindowWatch {
  shown(): boolean;
  dispose(): void;
}

export function watchWinterWindowShown(onChange: () => void): WinterWindowWatch {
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
