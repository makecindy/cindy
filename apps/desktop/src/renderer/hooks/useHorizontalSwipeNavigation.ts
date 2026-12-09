import { useEffect, useRef, useState } from 'react';

import type { SessionBrowseNavigation } from '@/features/cc-agent/useSessionBrowseHistory';
import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import {
  createHorizontalSwipeGesture,
  hardwareKeyToNavigationDirection,
  isHorizontalSwipeBlockedByTarget,
  mouseButtonToNavigationDirection,
  type NavigationGestureDirection,
  type SwipeIndicatorState,
} from '../../shared/navigationGestures';

const SIDE_BUTTON_DEDUP_MS = 120;
const MODIFIER_ONLY_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift']);

function isInterruptingShortcut(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey || event.altKey) && !MODIFIER_ONLY_KEYS.has(event.key);
}

export interface UseHorizontalSwipeNavigationOptions {
  enabled?: boolean;
}

export function useHorizontalSwipeNavigation(
  navigation: SessionBrowseNavigation,
  options: UseHorizontalSwipeNavigationOptions = {},
): SwipeIndicatorState | null {
  const enabled = options.enabled ?? true;
  const [indicator, setIndicator] = useState<SwipeIndicatorState | null>(null);

  const navRef = useRef(navigation);
  navRef.current = navigation;

  useEffect(() => {
    if (!enabled) {
      setIndicator(null);
      return;
    }

    let lastSideActionAt = 0;
    let lastSideDirection: NavigationGestureDirection | null = null;

    const trigger = (
      direction: NavigationGestureDirection,
      dedupSideAction: boolean,
    ): boolean => {
      if (isAppInteractionLocked()) return false;
      if (dedupSideAction) {
        const now = Date.now();
        if (
          lastSideDirection === direction &&
          now - lastSideActionAt < SIDE_BUTTON_DEDUP_MS
        ) {
          return false;
        }
        lastSideActionAt = now;
        lastSideDirection = direction;
      }
      return direction === 'back' ? navRef.current.goBack() : navRef.current.goForward();
    };

    const gesture = createHorizontalSwipeGesture({
      canNavigate: (direction) =>
        direction === 'back' ? navRef.current.canBack : navRef.current.canForward,
      isBlockedTarget: (target, direction) =>
        isHorizontalSwipeBlockedByTarget(target, direction, { excludeDialogs: true }),
      isDisabled: () => isAppInteractionLocked(),
      onProgress: (next) => {
        setIndicator((prev) => {
          if (
            prev &&
            prev.direction === next.direction &&
            prev.ready === next.ready &&
            Math.abs(prev.progress - next.progress) < 0.015
          ) {
            return prev;
          }
          return next;
        });
      },
      onEnd: () => setIndicator(null),
      onTrigger: (direction) => {
        trigger(direction, false);
      },
    });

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
      if (!direction) return;
      event.preventDefault();
      trigger(direction, true);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.defaultPrevented) {
        const direction = hardwareKeyToNavigationDirection(event.key);
        if (direction) {
          if (trigger(direction, true)) {
            event.preventDefault();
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

    let pendingExactEndRaf: number | null = null;
    const cancelPendingExactEnd = () => {
      if (pendingExactEndRaf !== null) {
        cancelAnimationFrame(pendingExactEndRaf);
        pendingExactEndRaf = null;
      }
    };

    const offNative = window.electronAPI?.onWindowNavigationGesture?.((event) => {
      if (event.type === 'scroll-begin') {
        cancelPendingExactEnd();
        gesture.onScrollBegin(event.exact);
      } else if (event.type === 'scroll-end') {
        cancelPendingExactEnd();
        if (event.exact && event.reason === 'end' && typeof requestAnimationFrame === 'function') {
          pendingExactEndRaf = requestAnimationFrame(() => {
            pendingExactEndRaf = null;
            gesture.onScrollEnd('end', true);
          });
        } else {
          gesture.onScrollEnd(event.reason, event.exact);
        }
      } else if (event.type === 'momentum-end') {
        gesture.onMomentumEnd();
      } else if (event.type === 'navigate') {
        cancelPendingExactEnd();
        gesture.cancel();
        trigger(event.direction, event.source === 'app-command');
      }
    });

    window.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('mousedown', onMouseDownOrAuxClick, true);
    window.addEventListener('auxclick', onMouseDownOrAuxClick, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('paste', onInterrupt, true);
    window.addEventListener('cut', onInterrupt, true);
    window.addEventListener('copy', onInterrupt, true);
    window.addEventListener('compositionstart', onInterrupt, true);
    window.addEventListener('blur', onBlur);

    return () => {
      cancelPendingExactEnd();
      offNative?.();
      gesture.dispose();
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('mousedown', onMouseDownOrAuxClick, true);
      window.removeEventListener('auxclick', onMouseDownOrAuxClick, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('paste', onInterrupt, true);
      window.removeEventListener('cut', onInterrupt, true);
      window.removeEventListener('copy', onInterrupt, true);
      window.removeEventListener('compositionstart', onInterrupt, true);
      window.removeEventListener('blur', onBlur);
      setIndicator(null);
    };
  }, [enabled]);

  return indicator;
}
