/**
 * useHorizontalSwipeNavigation —— 桌面主窗 / 副窗的跨平台手势与侧键前进/后退。
 *
 * 统一汇聚四类输入并驱动 `useSessionBrowseHistory`：
 *  1. 触控板双指水平滑动（macOS / Windows Precision Touchpad / Linux Wayland，
 *     及 X11 静默超时兜底）—— 配边缘胶囊指示器、横向滚动区避让、惯性尾滑去重；
 *  2. macOS 三指轻扫（主进程 `BrowserWindow` `'swipe'` 经 IPC 推入）；
 *  3. Windows / Linux 鼠标侧键与多媒体键（主进程 `'app-command'` 经 IPC 推入）；
 *  4. 外接鼠标侧键 DOM 兜底（`mouseup` button 3/4，覆盖 macOS 上不发 `app-command`
 *     的第三方鼠标，并在 120ms 窗口内与 `app-command` 去重防双跳）+ 硬件键盘
 *     `BrowserBack` / `BrowserForward` 键。
 */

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

/** 同一侧键按下在部分平台可能先后触发主进程 app-command 与 renderer mouseup，
 *  该窗口内同方向二次到达直接丢弃。 */
const SIDE_BUTTON_DEDUP_MS = 120;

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
      // 已被局部交互（如 PDF 缩放、自定义画布）显式消费的 wheel 不介入。
      if (event.defaultPrevented) {
        gesture.cancel();
        return;
      }
      gesture.onWheel({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        buttons: event.buttons,
        target: event.target,
      });
    };

    const onMouseDownOrAuxClick = (event: MouseEvent): void => {
      if (mouseButtonToNavigationDirection(event.button) !== null) {
        event.preventDefault();
      }
    };

    const onMouseUp = (event: MouseEvent): void => {
      const direction = mouseButtonToNavigationDirection(event.button);
      if (!direction) return;
      event.preventDefault();
      trigger(direction, true);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const direction = hardwareKeyToNavigationDirection(event.key);
      if (!direction) return;
      if (trigger(direction, true)) {
        event.preventDefault();
      }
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
          // 让同一 vsync 帧内仍在 Chromium 队列中的最后一帧 wheel 先落进状态机，再按精确抬手结算。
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

    // 冒泡阶段被动监听：不阻断正常滚动合成，同时能观察子控件是否调用了 preventDefault。
    window.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('mousedown', onMouseDownOrAuxClick, true);
    window.addEventListener('auxclick', onMouseDownOrAuxClick, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('keydown', onKeyDown, true);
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
      window.removeEventListener('blur', onBlur);
      setIndicator(null);
    };
  }, [enabled]);

  return indicator;
}
