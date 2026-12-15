import { useSyncExternalStore } from 'react';

import type { SidebarTabWindowsState } from '../../shared/sidebarTabWindow';

const EMPTY_STATE: SidebarTabWindowsState = Object.freeze({}) as SidebarTabWindowsState;

let state: SidebarTabWindowsState = EMPTY_STATE;
const subscribers = new Set<() => void>();
let wired = false;
let bootstrapPromise: Promise<void> | null = null;

function setState(next: SidebarTabWindowsState): void {
  state = next ?? EMPTY_STATE;
  subscribers.forEach((cb) => cb());
}

function ensureWired(): void {
  if (wired) return;
  wired = true;
  const api = typeof window !== 'undefined' ? window.electronAPI?.sidebarTabWindow : undefined;
  if (!api) return;
  try {
    if (typeof api.onStateChanged === 'function') api.onStateChanged((next) => setState(next));
  } catch {
  }
  if (!bootstrapPromise && typeof api.getState === 'function') {
    try {
      bootstrapPromise = api
        .getState()
        .then((next) => setState(next))
        .catch(() => undefined);
    } catch {
      bootstrapPromise = null;
    }
  }
}

export function getSidebarTabWindowsState(): SidebarTabWindowsState {
  ensureWired();
  return state;
}

export async function ensureSidebarTabWindowsStateReady(): Promise<SidebarTabWindowsState> {
  ensureWired();
  if (bootstrapPromise) {
    await bootstrapPromise.catch(() => undefined);
  }
  return state;
}

export function isTabPoppedOut(tabId: string): boolean {
  return getSidebarTabWindowsState()[tabId] !== undefined;
}

export function findPoppedOutTabIdByTopicKey(topicKey: string): string | null {
  if (!topicKey) return null;
  for (const [tabId, entry] of Object.entries(getSidebarTabWindowsState())) {
    if (entry.topicKey === topicKey) return tabId;
  }
  return null;
}

function subscribe(cb: () => void): () => void {
  ensureWired();
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export function useSidebarTabWindowsState(): SidebarTabWindowsState {
  return useSyncExternalStore(subscribe, getSidebarTabWindowsState);
}

export interface SidebarTabWindowSummary {
  windowId: string;
  sessionId: string | null;
  tabIds: string[];
}

export function summarizeSidebarTabWindows(
  state: SidebarTabWindowsState,
): SidebarTabWindowSummary[] {
  const byWindow = new Map<string, SidebarTabWindowSummary>();
  for (const [tabId, entry] of Object.entries(state)) {
    let summary = byWindow.get(entry.windowId);
    if (!summary) {
      summary = { windowId: entry.windowId, sessionId: null, tabIds: [] };
      byWindow.set(entry.windowId, summary);
    }
    summary.tabIds.push(tabId);
    if (entry.sessionId !== null) summary.sessionId = entry.sessionId;
  }
  return [...byWindow.values()];
}

export function __setSidebarTabWindowsStateForTest(next: SidebarTabWindowsState): void {
  wired = true;
  setState(next);
}

export function __resetSidebarTabWindowsStateForTest(): void {
  state = EMPTY_STATE;
  subscribers.clear();
  wired = false;
  bootstrapPromise = null;
}
