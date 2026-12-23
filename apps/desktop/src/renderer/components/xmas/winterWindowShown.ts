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

export function watchFocusedWinterWindow(onChange: () => void): WinterWindowWatch {
  const view = watchWinterWindowShown(onChange);
  window.addEventListener('blur', onChange);
  window.addEventListener('focus', onChange);
  return {
    shown: () => view.shown() && document.hasFocus(),
    dispose: () => {
      window.removeEventListener('blur', onChange);
      window.removeEventListener('focus', onChange);
      view.dispose();
    },
  };
}
