import { ipcRenderer } from 'electron';

import {
  createHorizontalSwipeGesture,
  GUEST_SCROLL_LIFECYCLE_CHANNEL,
  hardwareKeyToNavigationDirection,
  isHorizontalSwipeBlockedByTarget,
  mouseButtonToNavigationDirection,
  parseGuestScrollLifecycleEvent,
  RSB_BROWSER_SWIPE_HOST_CHANNEL,
  type GuestBrowserSwipeMessage,
  type NavigationGestureDirection,
} from '../shared/navigationGestures';

const MODIFIER_ONLY_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift']);

function isInterruptingShortcut(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey || event.altKey) && !MODIFIER_ONLY_KEYS.has(event.key);
}

export interface InstallGuestSwipeNavigationOptions {
  isDisabled?: () => boolean;
  platform?: string;
  navigatePopupHistory?: (direction: NavigationGestureDirection) => void;
}

export function installGuestSwipeNavigation(
  options: InstallGuestSwipeNavigationOptions = {},
): () => void {
  const platform =
    options.platform ?? (typeof process !== 'undefined' ? process.platform : '');
  const navigatePopupHistory = options.navigatePopupHistory;
  const post = (message: GuestBrowserSwipeMessage): void => {
    try {
      ipcRenderer.sendToHost(RSB_BROWSER_SWIPE_HOST_CHANNEL, message);
    } catch {
    }
  };

  let lastEmittedProgress = -1;
  let lastEmittedReady = false;
  let lastEmittedDirection: 'back' | 'forward' | null = null;

  const gesture = createHorizontalSwipeGesture({
    canNavigate: () => true,
    isBlockedTarget: (target, direction) =>
      isHorizontalSwipeBlockedByTarget(target, direction, { excludeDialogs: false }),
    isDisabled: options.isDisabled,
    onProgress: ({ direction, progress, ready }) => {
      if (navigatePopupHistory) return;
      const quantized = Math.round(progress * 50) / 50;
      if (
        direction === lastEmittedDirection &&
        quantized === lastEmittedProgress &&
        ready === lastEmittedReady
      ) {
        return;
      }
      lastEmittedDirection = direction;
      lastEmittedProgress = quantized;
      lastEmittedReady = ready;
      post({ type: 'progress', direction, progress, ready });
    },
    onEnd: () => {
      if (navigatePopupHistory) return;
      lastEmittedDirection = null;
      lastEmittedProgress = -1;
      lastEmittedReady = false;
      post({ type: 'end' });
    },
    onTrigger: (direction) => {
      if (navigatePopupHistory) navigatePopupHistory(direction);
      else post({ type: 'navigate', direction, source: 'wheel' });
    },
  });

  let pendingExactEndRaf: number | null = null;
  const cancelPendingExactEnd = (): void => {
    if (pendingExactEndRaf !== null) {
      cancelAnimationFrame(pendingExactEndRaf);
      pendingExactEndRaf = null;
    }
  };

  const onLifecycle = (_event: unknown, raw: unknown): void => {
    const parsed = parseGuestScrollLifecycleEvent(raw);
    if (!parsed) return;
    if (parsed.type === 'scroll-begin') {
      cancelPendingExactEnd();
      gesture.onScrollBegin(parsed.exact);
    } else if (parsed.type === 'momentum-end') {
      gesture.onMomentumEnd();
    } else if (parsed.type === 'interrupt') {
      cancelPendingExactEnd();
      gesture.interrupt();
    } else {
      cancelPendingExactEnd();
      if (parsed.exact && parsed.reason === 'end' && typeof requestAnimationFrame === 'function') {
        pendingExactEndRaf = requestAnimationFrame(() => {
          pendingExactEndRaf = null;
          gesture.onScrollEnd('end', true);
        });
      } else {
        gesture.onScrollEnd(parsed.reason, parsed.exact);
      }
    }
  };

  const onWheel = (event: WheelEvent): void => {
    gesture.onWheel({
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      buttons: event.buttons,
      defaultPrevented: event.defaultPrevented,
      target: event.composedPath(),
    });
  };

  const onMouseDownOrAuxClick = (event: MouseEvent): void => {
    if (mouseButtonToNavigationDirection(event.button) !== null) {
      event.preventDefault();
      return;
    }
    if (event.type === 'mousedown') {
      gesture.interrupt();
    }
  };

  const onMouseUp = (event: MouseEvent): void => {
    const direction = mouseButtonToNavigationDirection(event.button);
    if (!direction || options.isDisabled?.()) return;
    event.preventDefault();
    if (platform === 'darwin') {
      post({ type: 'navigate', direction, source: 'mouse' });
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (options.isDisabled?.()) return;
    if (!navigatePopupHistory && !event.defaultPrevented) {
      const direction = hardwareKeyToNavigationDirection(event.key);
      if (direction) {
        event.preventDefault();
        if (platform === 'darwin') {
          post({ type: 'navigate', direction, source: 'keyboard' });
        }
        return;
      }
    }
    if (isInterruptingShortcut(event)) {
      gesture.interrupt();
    }
  };

  const onInterrupt = (): void => {
    gesture.interrupt();
  };

  const onBlur = (): void => {
    gesture.cancel();
  };

  ipcRenderer.on(GUEST_SCROLL_LIFECYCLE_CHANNEL, onLifecycle);
  window.addEventListener('wheel', onWheel, { passive: true });
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('paste', onInterrupt, true);
  window.addEventListener('cut', onInterrupt, true);
  window.addEventListener('copy', onInterrupt, true);
  window.addEventListener('compositionstart', onInterrupt, true);
  if (!navigatePopupHistory) {
    window.addEventListener('mousedown', onMouseDownOrAuxClick, true);
    window.addEventListener('auxclick', onMouseDownOrAuxClick, true);
    window.addEventListener('mouseup', onMouseUp, true);
  } else {
    window.addEventListener('mousedown', onInterrupt, true);
  }
  window.addEventListener('blur', onBlur);

  return () => {
    cancelPendingExactEnd();
    gesture.dispose();
    if (typeof ipcRenderer.removeListener === 'function') {
      ipcRenderer.removeListener(GUEST_SCROLL_LIFECYCLE_CHANNEL, onLifecycle);
    }
    window.removeEventListener('wheel', onWheel);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('paste', onInterrupt, true);
    window.removeEventListener('cut', onInterrupt, true);
    window.removeEventListener('copy', onInterrupt, true);
    window.removeEventListener('compositionstart', onInterrupt, true);
    if (!navigatePopupHistory) {
      window.removeEventListener('mousedown', onMouseDownOrAuxClick, true);
      window.removeEventListener('auxclick', onMouseDownOrAuxClick, true);
      window.removeEventListener('mouseup', onMouseUp, true);
    } else {
      window.removeEventListener('mousedown', onInterrupt, true);
    }
    window.removeEventListener('blur', onBlur);
  };
}
