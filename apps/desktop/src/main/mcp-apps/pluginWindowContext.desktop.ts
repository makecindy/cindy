import { BrowserWindow, webContents } from 'electron';
import { PLUGIN_APP_REGION } from '../../shared/brandRegion.js';
import type { LocalPluginEnvironment } from './host.js';

const observers = new WeakMap<BrowserWindow, { listeners: Set<() => void>; stop(): void }>();
const events = ['focus', 'blur', 'show', 'hide', 'restore', 'minimize'] as const;

function subscribe(window: BrowserWindow, changed: () => void): () => void {
  let group = observers.get(window);
  if (!group) {
    const listeners = new Set<() => void>();
    const notify = () => { for (const listener of listeners) listener(); };
    const emitter: NodeJS.EventEmitter = window;
    for (const event of events) emitter.on(event, notify);
    group = { listeners, stop: () => {
      for (const event of events) emitter.removeListener(event, notify);
    } };
    observers.set(window, group);
  }
  group.listeners.add(changed);
  return () => {
    if (group.listeners.delete(changed) && group.listeners.size === 0) {
      group.stop();
      observers.delete(window);
    }
  };
}

export function pluginViewControllerId(caller: string | undefined): number | undefined {
  const match = /^renderer:(\d+)$/.exec(caller ?? '');
  const id = match ? Number(match[1]) : undefined;
  return Number.isSafeInteger(id) ? id : undefined;
}

export function pluginViewController(caller: string) {
  const id = pluginViewControllerId(caller);
  const contents = id === undefined ? undefined : webContents.fromId(id);
  return contents && !contents.isDestroyed() ? contents : undefined;
}

export function pluginViewControllerWindow(caller: string): BrowserWindow | undefined {
  const contents = pluginViewController(caller);
  const window = contents && BrowserWindow.fromWebContents(contents);
  return window && !window.isDestroyed() ? window : undefined;
}

export function localPluginEnvironment(caller: string): LocalPluginEnvironment | undefined {
  const window = pluginViewControllerWindow(caller);
  if (!window) return undefined;
  return {
    read: () => ({
      region: PLUGIN_APP_REGION,
      window: {
        visible: !window.isDestroyed() && window.isVisible() && !window.isMinimized(),
        focused: !window.isDestroyed() && window.isFocused(),
      },
    }),
    subscribe: changed => subscribe(window, changed),
  };
}
