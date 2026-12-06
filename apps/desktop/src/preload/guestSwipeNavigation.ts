/**
 * guestSwipeNavigation —— RSB 内置浏览器 `<webview>` 的双指左右滑与侧键前进/后退。
 *
 * 运行在 browserCommentPreload 的隔离 preload 世界（contextIsolation=true, sandbox=true）：
 *  - 默认零 DOM 修改、零样式注入、不向网页 window 暴露任何对象。
 *  - 监听被动 `wheel` 与 main 推来的滚动生命周期，驱动共享 `createHorizontalSwipeGesture`；
 *    直接在本页真实 DOM 上同步做横向滚动容器避让（代码块、宽表格、横向画布等）。
 *  - 监听鼠标侧键（button 3/4，覆盖 macOS 外接鼠标与跨平台兜底）与 `BrowserBack`/`BrowserForward`
 *    硬件键，阻止 Chromium 绕过宿主自行双跳，经 `ipcRenderer.sendToHost` 交由宿主执行网页前进/后退。
 */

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

export interface InstallGuestSwipeNavigationOptions {
  /** 返回 true 时暂停手势（例如页面评论框选模式开启期间）。 */
  isDisabled?: () => boolean;
  /** 可选平台覆写（默认 process.platform，供单测验证跨平台行为）。 */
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
      // Guest tearing down; ignore.
    }
  };

  let lastEmittedProgress = -1;
  let lastEmittedReady = false;
  let lastEmittedDirection: 'back' | 'forward' | null = null;

  const gesture = createHorizontalSwipeGesture({
    // Guest 网页内的 `<webview>` 不能直接查 canGoBack/canGoForward，
    // 由宿主 BrowserTabBody 按真实历史状态决定是否展示指示器与执行导航。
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
    }
  };

  const onMouseUp = (event: MouseEvent): void => {
    const direction = mouseButtonToNavigationDirection(event.button);
    if (!direction || options.isDisabled?.()) return;
    event.preventDefault();
    // Windows / Linux 的鼠标侧键由主进程 BrowserWindow 'app-command' 统一路由到当前
    // 聚焦的 guest webContents，避免在此再发一次导致双跳；macOS 无 app-command，
    // 由 guest preload 主动通知宿主执行网页前进/后退。
    if (platform === 'darwin') {
      post({ type: 'navigate', direction, source: 'mouse' });
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || options.isDisabled?.()) return;
    const direction = hardwareKeyToNavigationDirection(event.key);
    if (!direction) return;
    event.preventDefault();
    if (platform === 'darwin') {
      post({ type: 'navigate', direction, source: 'keyboard' });
    }
  };

  const onBlur = (): void => {
    gesture.cancel();
  };

  ipcRenderer.on(GUEST_SCROLL_LIFECYCLE_CHANNEL, onLifecycle);
  // 冒泡阶段被动监听：既不阻塞页面滚动，又能看到网页自己是否对 wheel 调了 preventDefault。
  window.addEventListener('wheel', onWheel, { passive: true });
  if (!navigatePopupHistory) {
    window.addEventListener('mousedown', onMouseDownOrAuxClick, true);
    window.addEventListener('auxclick', onMouseDownOrAuxClick, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('keydown', onKeyDown, true);
  }
  window.addEventListener('blur', onBlur);

  return () => {
    cancelPendingExactEnd();
    gesture.dispose();
    if (typeof ipcRenderer.removeListener === 'function') {
      ipcRenderer.removeListener(GUEST_SCROLL_LIFECYCLE_CHANNEL, onLifecycle);
    }
    window.removeEventListener('wheel', onWheel);
    window.removeEventListener('mousedown', onMouseDownOrAuxClick, true);
    window.removeEventListener('auxclick', onMouseDownOrAuxClick, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('blur', onBlur);
  };
}
