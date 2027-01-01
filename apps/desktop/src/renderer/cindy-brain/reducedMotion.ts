export interface ReducedMotionWatch {
  reduced(): boolean;
  dispose(): void;
}

export function watchReducedMotion(onChange: () => void): ReducedMotionWatch {
  const system = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const appearance = window.electronAPI?.appearanceSettings;
  const read = () => Boolean(system?.matches || appearance?.getSync?.()?.motion === 0);
  let reduced = read();
  const sync = () => {
    const next = read();
    if (next === reduced) return;
    reduced = next;
    onChange();
  };
  system?.addEventListener('change', sync);
  const offAppearance = appearance?.onChanged?.(sync);
  return {
    reduced: () => reduced,
    dispose: () => {
      system?.removeEventListener('change', sync);
      offAppearance?.();
    },
  };
}
