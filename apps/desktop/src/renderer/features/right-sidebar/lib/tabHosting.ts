import { useSyncExternalStore } from 'react';

import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { clearBrowserTabNavigation } from './browserTabNavigation';
import { browserWebviewPool } from './browserWebviewPool';

let hosted: ReadonlySet<string> = new Set();
const subscribers = new Set<() => void>();
const pendingTabHandoffs = new Map<string, Promise<void>>();

export function trackTabHandoff(tabId: string, handoff: () => Promise<void>): Promise<void> {
  const pending = pendingTabHandoffs.get(tabId);
  const transfer = (pending ? pending.then(handoff, handoff) : handoff()).finally(() => {
    if (pendingTabHandoffs.get(tabId) === transfer) pendingTabHandoffs.delete(tabId);
  });
  pendingTabHandoffs.set(tabId, transfer);
  return transfer;
}

export function getPendingTabHandoff(tabId: string): Promise<void> | undefined {
  return pendingTabHandoffs.get(tabId);
}

function notify(): void {
  for (const cb of [...subscribers]) cb();
}

export function releaseBrowserTabHost(tabId: string): void {
  clearBrowserTabNavigation(tabId);
  browserWebviewPool.release(tabId);
}

export function setHostedTabIds(tabIds: readonly string[]): void {
  const previous = hosted;
  const next = new Set(tabIds);
  if (next.size === previous.size && [...next].every((id) => previous.has(id))) return;
  hosted = next;
  for (const id of previous) {
    if (!next.has(id)) releaseBrowserTabHost(id);
  }
  notify();
}

export function addHostedTabId(tabId: string): void {
  if (hosted.has(tabId)) return;
  hosted = new Set([...hosted, tabId]);
  notify();
}

export function getHostedTabIds(): ReadonlySet<string> {
  return hosted;
}

export function removeHostedTabId(tabId: string): void {
  if (!hosted.has(tabId)) return;
  setHostedTabIds([...hosted].filter(id => id !== tabId));
}

export function isTabHostedHere(tabId: string): boolean {
  if (isSidebarTabWindow()) return hosted.has(tabId);
  return !isTabPoppedOut(tabId);
}

function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export function useHostedTabIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getHostedTabIds);
}

export function __resetTabHostingForTest(): void {
  hosted = new Set();
  subscribers.clear();
}
