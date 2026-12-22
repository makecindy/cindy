const ACTIVATION_WINDOW_MS = 120;
const RELEASE_GUARD_MS = 300;

export type SwallowEventKind =
  | 'blur'
  | 'focus'
  | 'pointerdown'
  | 'mousedown'
  | 'pointerup'
  | 'mouseup'
  | 'click';

export interface SwallowInput {
  kind: SwallowEventKind;
  nowMs: number;
}

export interface SwallowActivationState {
  handle(input: SwallowInput): boolean;
}

export function createSwallowActivationState(): SwallowActivationState {
  let wasBlurred = false;
  let armedAt: number | null = null;
  let heldDown = false;
  let releaseGuardUntilMs: number | null = null;

  function handle(input: SwallowInput): boolean {
    const { kind, nowMs } = input;

    if (armedAt !== null && nowMs - armedAt > ACTIVATION_WINDOW_MS) {
      armedAt = null;
    }
    if (!heldDown && releaseGuardUntilMs !== null && nowMs > releaseGuardUntilMs) {
      releaseGuardUntilMs = null;
    }

    if (kind === 'blur') {
      wasBlurred = true;
      armedAt = null;
      heldDown = false;
      releaseGuardUntilMs = null;
      return false;
    }
    if (kind === 'focus') {
      if (wasBlurred) {
        armedAt = nowMs;
      }
      wasBlurred = false;
      return false;
    }

    if (kind === 'pointerdown' || kind === 'mousedown') {
      if (armedAt !== null) {
        heldDown = true;
        armedAt = null;
        releaseGuardUntilMs = null;
        return true;
      }
      if (heldDown && kind === 'mousedown') {
        return true;
      }
      heldDown = false;
      releaseGuardUntilMs = null;
      return false;
    }

    if (kind === 'pointerup' || kind === 'mouseup') {
      if (heldDown) {
        heldDown = false;
        releaseGuardUntilMs = nowMs + RELEASE_GUARD_MS;
        return true;
      }
      if (releaseGuardUntilMs !== null) {
        return true;
      }
      return false;
    }

    if (heldDown || releaseGuardUntilMs !== null) {
      heldDown = false;
      releaseGuardUntilMs = null;
      return true;
    }
    return false;
  }

  return { handle };
}

export interface SwallowInstallTarget {
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  platform: string;
  performanceNow: () => number;
  isEnabled?: () => boolean;
}

const DOM_EVENT_KINDS = [
  'pointerdown',
  'mousedown',
  'pointerup',
  'mouseup',
  'click',
] as const satisfies readonly Exclude<SwallowEventKind, 'blur' | 'focus'>[];

function resolveDefaultTarget(): SwallowInstallTarget {
  const platform =
    typeof window !== 'undefined' && window.electronAPI
      ? window.electronAPI.platform
      : '';
  return {
    window,
    platform,
    performanceNow: () => performance.now(),
  };
}

export function installSwallowActivationClick(
  target: SwallowInstallTarget = resolveDefaultTarget(),
): () => void {
  if (target.platform !== 'win32' && target.platform !== 'linux') {
    return (): void => {};
  }

  const state = createSwallowActivationState();
  const registered: Array<{ type: string; listener: EventListener; capture: boolean }> = [];
  const isEnabled = target.isEnabled ?? ((): boolean => true);

  const add = (type: string, listener: EventListener, capture: boolean): void => {
    target.window.addEventListener(type, listener, capture);
    registered.push({ type, listener, capture });
  };

  add('focus', () => {
    if (!isEnabled()) return;
    state.handle({ kind: 'focus', nowMs: target.performanceNow() });
  }, false);
  add('blur', () => {
    if (!isEnabled()) return;
    state.handle({ kind: 'blur', nowMs: target.performanceNow() });
  }, false);

  for (const kind of DOM_EVENT_KINDS) {
    add(kind, (event) => {
      if ((event as MouseEvent).button !== 0) return;
      if (!isEnabled()) return;
      const swallow = state.handle({ kind, nowMs: target.performanceNow() });
      if (swallow) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    }, true);
  }

  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    for (const { type, listener, capture } of registered) {
      target.window.removeEventListener(type, listener, capture);
    }
  };
}
