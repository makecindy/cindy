export interface WinterMotionQuery {
  readonly matches: boolean;
  addEventListener(type: 'change', listener: () => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

const MEDIA_QUERY = '(prefers-reduced-motion: reduce)';

export function winterReducedMotion(win: Window): WinterMotionQuery {
  const system = typeof win.matchMedia === 'function' ? win.matchMedia(MEDIA_QUERY) : null;
  const appearance = win.electronAPI?.appearanceSettings;
  let matches = Boolean(system?.matches || appearance?.getSync?.()?.motion === 0);
  const listeners = new Set<() => void>();
  let stopSystem: (() => void) | undefined;
  let stopAppearance: (() => void) | undefined;
  const sync = () => {
    const next = Boolean(system?.matches || appearance?.getSync?.()?.motion === 0);
    if (next === matches) return;
    matches = next;
    for (const listener of listeners) listener();
  };
  const start = () => {
    if (listeners.size !== 1) return;
    system?.addEventListener('change', sync);
    stopSystem = system ? () => system.removeEventListener('change', sync) : undefined;
    stopAppearance = appearance?.onChanged?.(sync);
  };
  const stop = () => {
    if (listeners.size) return;
    stopSystem?.();
    stopAppearance?.();
    stopSystem = undefined;
    stopAppearance = undefined;
  };
  return {
    get matches() { return matches; },
    addEventListener(_type, listener) {
      listeners.add(listener);
      start();
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
      stop();
    },
  };
}
