import { isWindowHidden } from '@/lib/hiddenAnimationGate';

export interface WinterWindowWatch {
  shown(): boolean;
  dispose(): void;
}

export function watchWinterWindowShown(onChange: () => void): WinterWindowWatch {
  let windowHidden = isWindowHidden();
  const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
    windowHidden = hidden;
    onChange();
  });
  document.addEventListener('visibilitychange', onChange);
  return {
    shown: () => document.visibilityState === 'visible' && !windowHidden,
    dispose: () => {
      offHidden?.();
      document.removeEventListener('visibilitychange', onChange);
    },
  };
}
