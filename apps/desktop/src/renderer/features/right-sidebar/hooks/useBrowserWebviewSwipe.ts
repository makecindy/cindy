/**
 * useBrowserWebviewSwipe —— 承接 RSB 内置浏览器 `<webview>` 的双指左右滑与侧键信号。
 *
 * guest preload（guestSwipeNavigation.ts）通过 `ipcRenderer.sendToHost(RSB_BROWSER_SWIPE_HOST_CHANNEL)`
 * 推来三类消息：
 *  - `progress`：仅当当前方向可导航（canGoBack / canGoForward）时更新局部边缘指示器；
 *  - `end`：收起指示器；
 *  - `navigate`：执行 `goBack()` / `goForward()`（对刚完成导航的 120ms 窗口内重复侧键做去重）。
 */

import { useEffect, useRef, useState } from 'react';
import type { IpcMessageEvent, WebviewTag } from 'electron';

import {
  parseGuestBrowserSwipeMessage,
  RSB_BROWSER_SWIPE_HOST_CHANNEL,
  type SwipeIndicatorState,
} from '../../../../shared/navigationGestures';

const NAVIGATE_DEDUP_MS = 120;

export interface UseBrowserWebviewSwipeOptions {
  webview: WebviewTag | null;
  enabled: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack: () => void;
  goForward: () => void;
}

export function useBrowserWebviewSwipe({
  webview,
  enabled,
  canGoBack,
  canGoForward,
  goBack,
  goForward,
}: UseBrowserWebviewSwipeOptions): SwipeIndicatorState | null {
  const [indicator, setIndicator] = useState<SwipeIndicatorState | null>(null);

  const stateRef = useRef({ canGoBack, canGoForward, goBack, goForward });
  stateRef.current = { canGoBack, canGoForward, goBack, goForward };

  useEffect(() => {
    if (!enabled || !webview) {
      setIndicator(null);
      return;
    }

    let lastNavigateAt = 0;

    const markNavigated = () => {
      lastNavigateAt = Date.now();
      setIndicator(null);
    };

    const onIpcMessage = (rawEvent: Event) => {
      const event = rawEvent as IpcMessageEvent;
      if (event.channel !== RSB_BROWSER_SWIPE_HOST_CHANNEL) return;
      const parsed = parseGuestBrowserSwipeMessage(event.args?.[0]);
      if (!parsed) return;

      const { canGoBack: canBack, canGoForward: canForward, goBack: back, goForward: forward } =
        stateRef.current;

      if (parsed.type === 'end') {
        setIndicator(null);
        return;
      }

      if (parsed.type === 'progress') {
        const allowed = parsed.direction === 'back' ? canBack : canForward;
        if (!allowed) {
          setIndicator(null);
          return;
        }
        setIndicator((prev) => {
          if (
            prev &&
            prev.direction === parsed.direction &&
            prev.ready === parsed.ready &&
            Math.abs(prev.progress - parsed.progress) < 0.015
          ) {
            return prev;
          }
          return {
            direction: parsed.direction,
            progress: parsed.progress,
            ready: parsed.ready,
          };
        });
        return;
      }

      // parsed.type === 'navigate'
      setIndicator(null);
      if (parsed.source !== 'wheel' && Date.now() - lastNavigateAt < NAVIGATE_DEDUP_MS) {
        return;
      }
      if (parsed.direction === 'back' && canBack) {
        lastNavigateAt = Date.now();
        back();
      } else if (parsed.direction === 'forward' && canForward) {
        lastNavigateAt = Date.now();
        forward();
      }
    };

    webview.addEventListener('ipc-message', onIpcMessage);
    webview.addEventListener('did-navigate', markNavigated);
    webview.addEventListener('did-navigate-in-page', markNavigated);

    return () => {
      webview.removeEventListener('ipc-message', onIpcMessage);
      webview.removeEventListener('did-navigate', markNavigated);
      webview.removeEventListener('did-navigate-in-page', markNavigated);
      setIndicator(null);
    };
  }, [enabled, webview]);

  return indicator;
}
