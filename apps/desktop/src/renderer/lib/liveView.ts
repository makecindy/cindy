import { useSyncExternalStore } from 'react';
import { projectLiveView } from './liveProjection';
import { isSecondaryWindow } from './secondaryWindow';
import { isSidebarWindow } from './sidebarWindow';

const listeners = new Set<() => void>();
let active: { child: Window; dispose: () => void } | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
}

export function closeLiveView() {
  if (!active) return;
  const { child, dispose } = active;
  active = undefined;
  dispose();
  if (!child.closed) child.close();
  notify();
}

function toggle() {
  if (active) return closeLiveView();
  const child = window.open('about:blank', 'CindyLiveProjection', 'popup,width=1920,height=1080');
  if (!child) return;
  try {
    const page = child.document;
    const frame = page.createElement('iframe');
    frame.title = 'Cindy Live';
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.style.cssText = 'display:block;width:100vw;height:100vh;border:0;pointer-events:none';
    page.body.style.cssText = 'margin:0;overflow:hidden;-webkit-app-region:drag';
    page.body.append(frame);
    if (!frame.contentDocument) throw new Error('Live view unavailable');
    const stop = projectLiveView(document, frame.contentDocument);
    const check = window.setInterval(() => {
      if (child.closed) closeLiveView();
    }, 500);
    window.addEventListener('pagehide', closeLiveView);
    active = {
      child,
      dispose() {
        window.removeEventListener('pagehide', closeLiveView);
        window.clearInterval(check);
        stop();
      },
    };
    page.title = 'Cindy Live';
    notify();
  } catch (error) {
    if (active) closeLiveView();
    else child.close();
    throw error;
  }
}

export function isLiveViewAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.electronAPI) && !isSecondaryWindow() && !isSidebarWindow();
}

export function setLiveViewOpen(open: boolean): boolean {
  if (open !== Boolean(active)) toggle();
  return Boolean(active) === open;
}

export function isLiveViewOpen(): boolean {
  return Boolean(active);
}

export function useLiveView() {
  const enabled = useSyncExternalStore(
    subscribe,
    () => Boolean(active),
    () => false,
  );
  const available = isLiveViewAvailable();
  return { enabled, available, toggle };
}
