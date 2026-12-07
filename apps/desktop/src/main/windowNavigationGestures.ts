/**
 * windowNavigationGestures —— Electron 主进程的前进/后退系统手势与侧键接线。
 *
 * 覆盖四类原生输入：
 *  1. macOS 原生 AppKit 被动滚动阶段监听（cindy-trackpad.node `watchScrollPhase`）：
 *     直接拿到 NSEventPhaseBegan / Ended / Cancelled 与 momentumPhase，做到贴指期间
 *     不提前消失、不提前触发，抬手瞬间 0 延迟结算并彻底隔离惯性尾滑。
 *  2. macOS `BrowserWindow` `'swipe'`（系统设为三指或双/三指轻扫切换页面时）。
 *  3. Windows / Linux `BrowserWindow` `'app-command'`（鼠标侧键 XButton1/XButton2
 *     及多媒体键盘 BrowserBack / BrowserForward，显式 preventDefault 防止 Chromium
 *     直接改走 window.history 或在 Linux 下双重触发）。
 *  4. 非 macOS（或原生 addon 不可用时的兜底）：`WebContents` `'input-event'` 的手势边界。
 *
 * 路由规则：
 *  - 当焦点位于已登记的右侧栏内置浏览器 guest（`<webview>` 或 native popup surface）
 *    时，`'swipe'` 与 `'app-command'` 直接驱动该网页前进/后退，不误切主任务；
 *  - 否则由宿主窗口消费：主窗/副窗推给 `useSessionBrowseHistory`，独立侧栏窗推给
 *    `RSB_BROWSER_COMMAND_CHANNEL`。
 */

import path from 'node:path';
import { createRequire } from 'node:module';

import { app, webContents, type BrowserWindow, type InputEvent, type WebContents } from 'electron';

import {
  GUEST_SCROLL_LIFECYCLE_CHANNEL,
  WINDOW_NAVIGATION_GESTURE_CHANNEL,
  type GuestScrollLifecycleEvent,
  type NavigationGestureDirection,
  type WindowNavigationGestureEvent,
} from '../shared/navigationGestures.js';

/** 与 webview-security.ts 的 RSB_BROWSER_COMMAND_CHANNEL 保持同名（避免循环依赖）。 */
const RSB_BROWSER_COMMAND_CHANNEL = 'rsb:browser-command';

export interface NativeScrollPhaseAddon {
  watchScrollPhase?: (handle: Buffer, callback: (phase: string) => void) => number | null;
  unwatchScrollPhase?: (id: number) => void;
}

const requireNative = createRequire(__filename);
let cachedAddon: NativeScrollPhaseAddon | null | undefined;

function loadNativeScrollPhaseAddon(): NativeScrollPhaseAddon | null {
  if (cachedAddon !== undefined) return cachedAddon;
  if (process.platform !== 'darwin') {
    cachedAddon = null;
    return null;
  }
  try {
    const base = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
    cachedAddon = requireNative(
      path.join(base, 'tools/trackpad/cindy-trackpad.node'),
    ) as NativeScrollPhaseAddon;
  } catch {
    cachedAddon = null;
  }
  return cachedAddon;
}

const registeredBrowserGuests = new WeakMap<WebContents, BrowserWindow | null>();
/** 按宿主窗口 id 追踪当前挂载的内置浏览器 guest，供 macOS 原生滚动阶段广播使用。 */
const browserGuestsByWindowId = new Map<number, Set<WebContents>>();
/** 已安装 macOS 原生 AppKit 滚动阶段监听的窗口 id 集合（避免同时叠发 Electron input-event）。 */
const windowsWithNativeScrollPhase = new Set<number>();

function mapNativePhaseToLifecycle(phase: string): GuestScrollLifecycleEvent | null {
  if (phase === 'begin') return { type: 'scroll-begin', exact: true };
  if (phase === 'end') return { type: 'scroll-end', reason: 'end', exact: true };
  if (phase === 'cancel') return { type: 'scroll-end', reason: 'cancel', exact: true };
  if (phase === 'momentum-begin') return { type: 'scroll-end', reason: 'fling', exact: true };
  if (phase === 'momentum-end') return { type: 'momentum-end' };
  return null;
}

function mapInputEventToLifecycle(
  type: InputEvent['type'],
): GuestScrollLifecycleEvent | null {
  if (type === 'gestureScrollBegin') return { type: 'scroll-begin' };
  if (type === 'gestureScrollEnd') return { type: 'scroll-end', reason: 'end' };
  if (type === 'gestureFlingStart') return { type: 'scroll-end', reason: 'fling' };
  if (type === 'gestureFlingCancel') return { type: 'scroll-end', reason: 'cancel' };
  return null;
}

function navigateWebContents(
  target: WebContents,
  direction: NavigationGestureDirection,
): boolean {
  if (target.isDestroyed()) return false;
  if (direction === 'back') {
    if (!target.canGoBack()) return false;
    target.goBack();
    return true;
  }
  if (!target.canGoForward()) return false;
  target.goForward();
  return true;
}

function getLiveWebContents(win: BrowserWindow): WebContents | null {
  if (win.isDestroyed()) return null;
  let contents: WebContents | null | undefined;
  try {
    contents = win.webContents;
    if (!contents || contents.isDestroyed()) return null;
  } catch {
    // During BrowserWindow teardown (e.g. win.destroy() on Windows), win.webContents
    // can be null or throw "Object has been destroyed" while win.isDestroyed() is still false.
    return null;
  }
  return contents;
}

function resolveFocusedBrowserGuest(
  win: BrowserWindow,
  hostContents: WebContents,
  getFocusedWebContents: () => WebContents | null,
): WebContents | null {
  const focused = getFocusedWebContents();
  if (!focused || focused.isDestroyed() || focused === hostContents) return null;
  if (!registeredBrowserGuests.has(focused)) return null;
  const host = (focused as WebContents & { hostWebContents?: WebContents | null }).hostWebContents;
  if (host && !host.isDestroyed()) {
    return host.id === hostContents.id ? focused : null;
  }
  const ownerWindow = registeredBrowserGuests.get(focused);
  if (ownerWindow && !ownerWindow.isDestroyed()) {
    return ownerWindow.id === win.id ? focused : null;
  }
  return focused;
}

export interface InstallWindowNavigationGesturesOptions {
  /** 'main' = 主窗/副窗（带任务浏览历史）；'sidebar' = 独立右侧栏窗口（仅导航内置浏览器）。 */
  role?: 'main' | 'sidebar';
  getFocusedWebContents?: () => WebContents | null;
  platform?: string;
  loadNativeAddon?: () => NativeScrollPhaseAddon | null;
}

export function installWindowNavigationGestures(
  win: BrowserWindow,
  options: InstallWindowNavigationGesturesOptions = {},
): void {
  const role = options.role ?? 'main';
  const getFocused = options.getFocusedWebContents ?? (() => webContents.getFocusedWebContents());
  const platform = options.platform ?? process.platform;
  const loadAddon = options.loadNativeAddon ?? loadNativeScrollPhaseAddon;

  const dispatchCommand = (
    direction: NavigationGestureDirection,
    source: 'swipe' | 'app-command',
  ): void => {
    const contents = getLiveWebContents(win);
    if (!contents) return;
    const focusedGuest = resolveFocusedBrowserGuest(win, contents, getFocused);
    if (focusedGuest) {
      navigateWebContents(focusedGuest, direction);
      return;
    }
    if (role === 'sidebar') {
      contents.send(RSB_BROWSER_COMMAND_CHANNEL, {
        command: direction === 'back' ? 'go-back' : 'go-forward',
      });
      return;
    }
    const payload: WindowNavigationGestureEvent = {
      type: 'navigate',
      direction,
      source,
    };
    contents.send(WINDOW_NAVIGATION_GESTURE_CHANNEL, payload);
  };

  // macOS 三指（或系统偏好设定的双/三指）轻扫。
  // 与 macOS 原生方向一致：手指向右轻扫（'right'）= 后退，手指向左轻扫（'left'）= 前进。
  win.on('swipe', (_event, direction) => {
    if (direction === 'right') {
      dispatchCommand('back', 'swipe');
    } else if (direction === 'left') {
      dispatchCommand('forward', 'swipe');
    }
  });

  // Windows / Linux 鼠标侧键（XButton1/XButton2）与键盘多媒体前进/后退键。
  win.on('app-command', (event, command) => {
    if (command === 'browser-backward') {
      event.preventDefault();
      dispatchCommand('back', 'app-command');
    } else if (command === 'browser-forward') {
      event.preventDefault();
      dispatchCommand('forward', 'app-command');
    }
  });

  // macOS 优先接入原生 AppKit 滚动阶段监听（精确区分贴指停住 vs 真正抬手 vs 惯性尾滑）。
  let nativeWatchId: number | null = null;
  if (platform === 'darwin' && typeof win.getNativeWindowHandle === 'function') {
    const addon = loadAddon();
    if (typeof addon?.watchScrollPhase === 'function') {
      try {
        const windowId = win.id;
        const handle = win.getNativeWindowHandle();
        const id = addon.watchScrollPhase(handle, (phase) => {
          const contents = getLiveWebContents(win);
          if (!contents) return;
          const lifecycle = mapNativePhaseToLifecycle(phase);
          if (!lifecycle) return;
          if (role === 'main') {
            contents.send(WINDOW_NAVIGATION_GESTURE_CHANNEL, lifecycle);
          }
          const guests = browserGuestsByWindowId.get(windowId);
          if (guests) {
            for (const guest of guests) {
              if (!guest.isDestroyed()) {
                guest.send(GUEST_SCROLL_LIFECYCLE_CHANNEL, lifecycle);
              }
            }
          }
        });
        if (typeof id === 'number') {
          nativeWatchId = id;
          windowsWithNativeScrollPhase.add(windowId);
          win.once('closed', () => {
            windowsWithNativeScrollPhase.delete(windowId);
            browserGuestsByWindowId.delete(windowId);
            if (nativeWatchId !== null) {
              try {
                addon.unwatchScrollPhase?.(nativeWatchId);
              } catch {
                // ignore teardown errors
              }
              nativeWatchId = null;
            }
          });
        }
      } catch {
        nativeWatchId = null;
      }
    }
  }

  // 非 macOS 或原生 addon 未就绪时，回落到 Electron WebContents input-event 生命周期。
  if (role === 'main' && nativeWatchId === null) {
    const contents = getLiveWebContents(win);
    if (contents) {
      contents.on('input-event', (_event, inputEvent) => {
        if (contents.isDestroyed()) return;
        const liveContents = getLiveWebContents(win);
        if (!liveContents || liveContents !== contents) return;
        const lifecycle = mapInputEventToLifecycle(inputEvent.type);
        if (!lifecycle) return;
        liveContents.send(WINDOW_NAVIGATION_GESTURE_CHANNEL, lifecycle);
      });
    }
  }
}

/**
 * 为右侧栏内置浏览器 guest（`<webview>` 或 native popup surface）挂载导航手势支持：
 *  - 登记到 guest 集合，让窗口级 `app-command` / `swipe` 在焦点位于浏览器内时路由到网页历史；
 *  - 若宿主窗口未装 macOS 原生滚动阶段监听，转发 guest `input-event` 生命周期到 guest preload。
 */
export function installBrowserGuestNavigationGestures(
  guestContents: WebContents,
  ownerWindow?: BrowserWindow | null,
): void {
  if (guestContents.isDestroyed()) return;
  registeredBrowserGuests.set(guestContents, ownerWindow ?? null);
  const ownerWindowId = ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow.id : null;
  if (ownerWindowId !== null) {
    let set = browserGuestsByWindowId.get(ownerWindowId);
    if (!set) {
      set = new Set();
      browserGuestsByWindowId.set(ownerWindowId, set);
    }
    set.add(guestContents);
    guestContents.once('destroyed', () => {
      const current = browserGuestsByWindowId.get(ownerWindowId);
      if (!current) return;
      current.delete(guestContents);
      if (current.size === 0) browserGuestsByWindowId.delete(ownerWindowId);
    });
  }

  guestContents.on('input-event', (_event, inputEvent) => {
    if (guestContents.isDestroyed()) return;
    // 宿主窗口已由 macOS 原生 AppKit 推精确阶段，不再重复发 Chromium 合成阶段。
    if (ownerWindowId !== null && windowsWithNativeScrollPhase.has(ownerWindowId)) return;
    const lifecycle = mapInputEventToLifecycle(inputEvent.type);
    if (!lifecycle) return;
    guestContents.send(GUEST_SCROLL_LIFECYCLE_CHANNEL, lifecycle);
  });
}
