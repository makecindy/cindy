export interface WinterMotionQuery {
  readonly matches: boolean;
  addEventListener(type: 'change', listener: () => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

const MOTION_ALLOWED: WinterMotionQuery = {
  matches: false,
  addEventListener() {},
  removeEventListener() {},
};

export function winterReducedMotion(win: Window): WinterMotionQuery {
  return typeof win.matchMedia === 'function'
    ? win.matchMedia('(prefers-reduced-motion: reduce)')
    : MOTION_ALLOWED;
}
