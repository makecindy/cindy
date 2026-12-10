import path from 'node:path';
import { createRequire } from 'node:module';

import { app, webContents, type BrowserWindow, type InputEvent, type WebContents } from 'electron';

import {
  GUEST_SCROLL_LIFECYCLE_CHANNEL,
  WINDOW_NAVIGATION_GESTURE_CHANNEL,
  type GuestScrollLifecycleEvent,
  type NavigationGestureDirection,
  type ScrollLifecycleEvent,
  type WindowNavigationGestureEvent,
} from '../shared/navigationGestures.js';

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
const browserGuestsByWindowId = new Map<number, Set<WebContents>>();
const windowsWithNativeScrollPhase = new Set<number>();

function mapNativePhaseToLifecycle(phase: string): ScrollLifecycleEvent | null {
  if (phase === 'begin') return { type: 'scroll-begin', exact: true };
  if (phase === 'end') return { type: 'scroll-end', reason: 'end', exact: true };
  if (phase === 'cancel') return { type: 'scroll-end', reason: 'cancel', exact: true };
  if (phase === 'momentum-begin') return { type: 'scroll-end', reason: 'fling', exact: true };
  if (phase === 'momentum-end') return { type: 'momentum-end' };
  return null;
}

function mapInputEventToLifecycle(
  type: InputEvent['type'],
): ScrollLifecycleEvent | null {
  if (type === 'gestureScrollBegin') return { type: 'scroll-begin' };
  if (type === 'gestureScrollEnd') return { type: 'scroll-end', reason: 'end' };
  if (type === 'gestureFlingStart') return { type: 'scroll-end', reason: 'fling' };
  if (type === 'gestureFlingCancel') return { type: 'scroll-end', reason: 'cancel' };
  return null;
}

export function interruptBrowserGuestNavigationGesture(guestContents: WebContents): void {
  if (guestContents.isDestroyed()) return;
  const payload: GuestScrollLifecycleEvent = { type: 'interrupt' };
  guestContents.send(GUEST_SCROLL_LIFECYCLE_CHANNEL, payload);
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
      interruptBrowserGuestNavigationGesture(focusedGuest);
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

  win.on('swipe', (_event, direction) => {
    if (direction === 'right') {
      dispatchCommand('back', 'swipe');
    } else if (direction === 'left') {
      dispatchCommand('forward', 'swipe');
    }
  });

  win.on('app-command', (event, command) => {
    if (command === 'browser-backward') {
      event.preventDefault();
      dispatchCommand('back', 'app-command');
    } else if (command === 'browser-forward') {
      event.preventDefault();
      dispatchCommand('forward', 'app-command');
    }
  });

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
    if (ownerWindowId !== null && windowsWithNativeScrollPhase.has(ownerWindowId)) return;
    const lifecycle = mapInputEventToLifecycle(inputEvent.type);
    if (!lifecycle) return;
    guestContents.send(GUEST_SCROLL_LIFECYCLE_CHANNEL, lifecycle);
  });
}
