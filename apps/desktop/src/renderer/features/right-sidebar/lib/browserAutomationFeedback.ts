import { useCallback, useSyncExternalStore } from 'react';

import type {
  RsbBrowserAutomationCursorEvent,
  RsbBrowserAutomationFeedbackEvent,
} from '../../../../shared/rsbBrowserBridge';

export interface BrowserTabAutomationFeedback {
  controlled: boolean;
  cursor: RsbBrowserAutomationCursorEvent | null;
}

const IDLE_FEEDBACK: BrowserTabAutomationFeedback = Object.freeze({
  controlled: false,
  cursor: null,
});

export const BROWSER_AUTOMATION_CURSOR_IDLE_MS = 4_000;

const feedbackByTab = new Map<string, BrowserTabAutomationFeedback>();
const listenersByTab = new Map<string, Set<() => void>>();
const cursorHideTimers = new Map<string, ReturnType<typeof setTimeout>>();

function notifyTab(tabId: string): void {
  const listeners = listenersByTab.get(tabId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function clearCursorHideTimer(tabId: string): void {
  const timer = cursorHideTimers.get(tabId);
  if (timer !== undefined) {
    clearTimeout(timer);
    cursorHideTimers.delete(tabId);
  }
}

function scheduleCursorHide(tabId: string, expectedSeq: number): void {
  clearCursorHideTimer(tabId);
  const timer = setTimeout(() => {
    cursorHideTimers.delete(tabId);
    const current = feedbackByTab.get(tabId);
    if (!current?.cursor || current.cursor.seq !== expectedSeq || current.cursor.pressed) return;
    feedbackByTab.set(tabId, { controlled: current.controlled, cursor: null });
    notifyTab(tabId);
  }, BROWSER_AUTOMATION_CURSOR_IDLE_MS);
  cursorHideTimers.set(tabId, timer);
}

export function getBrowserTabAutomationFeedback(tabId: string): BrowserTabAutomationFeedback {
  return feedbackByTab.get(tabId) ?? IDLE_FEEDBACK;
}

export function subscribeBrowserTabAutomationFeedback(
  tabId: string,
  listener: () => void,
): () => void {
  let listeners = listenersByTab.get(tabId);
  if (!listeners) {
    listeners = new Set();
    listenersByTab.set(tabId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByTab.get(tabId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByTab.delete(tabId);
  };
}

export function applyBrowserAutomationFeedback(event: RsbBrowserAutomationFeedbackEvent): void {
  if (!event || typeof event.tabId !== 'string' || event.tabId === '') return;
  const { tabId } = event;
  const current = feedbackByTab.get(tabId) ?? IDLE_FEEDBACK;
  if (event.kind === 'control-state') {
    if (!event.active) {
      clearCursorHideTimer(tabId);
      if (!feedbackByTab.delete(tabId)) return;
      notifyTab(tabId);
      return;
    }
    if (current.controlled) return;
    feedbackByTab.set(tabId, { controlled: true, cursor: current.cursor });
    notifyTab(tabId);
    return;
  }
  if (event.kind === 'cursor-clear') {
    clearCursorHideTimer(tabId);
    if (!current.cursor) return;
    feedbackByTab.set(tabId, { controlled: current.controlled, cursor: null });
    notifyTab(tabId);
    return;
  }
  if (event.kind === 'cursor') {
    if (!current.controlled) return;
    const nextCursor = event.cursor;
    if (
      !nextCursor
      || !Number.isFinite(nextCursor.x)
      || !Number.isFinite(nextCursor.y)
      || !Number.isFinite(nextCursor.seq)
    ) {
      return;
    }
    if (current.cursor && nextCursor.seq < current.cursor.seq) return;
    feedbackByTab.set(tabId, { controlled: true, cursor: nextCursor });
    if (nextCursor.pressed) {
      clearCursorHideTimer(tabId);
    } else {
      scheduleCursorHide(tabId, nextCursor.seq);
    }
    notifyTab(tabId);
  }
}

export function syncControlledBrowserTabs(controlledTabIds: readonly string[]): void {
  const nextSet = new Set(controlledTabIds);
  for (const tabId of [...feedbackByTab.keys()]) {
    if (!nextSet.has(tabId)) {
      clearBrowserAutomationFeedback(tabId);
    }
  }
  for (const tabId of nextSet) {
    if (!tabId) continue;
    applyBrowserAutomationFeedback({ kind: 'control-state', tabId, active: true });
  }
}

export function clearBrowserAutomationCursor(tabId: string): void {
  applyBrowserAutomationFeedback({ kind: 'cursor-clear', tabId });
}

export function clearBrowserAutomationFeedback(tabId: string): void {
  clearCursorHideTimer(tabId);
  if (!feedbackByTab.delete(tabId)) return;
  notifyTab(tabId);
}

export function resetBrowserAutomationFeedback(): void {
  const tabIds = [...feedbackByTab.keys()];
  for (const timer of cursorHideTimers.values()) clearTimeout(timer);
  cursorHideTimers.clear();
  feedbackByTab.clear();
  for (const tabId of tabIds) notifyTab(tabId);
}

export function useBrowserTabAutomationFeedback(
  tabId: string | null | undefined,
): BrowserTabAutomationFeedback {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!tabId) return () => undefined;
      return subscribeBrowserTabAutomationFeedback(tabId, onStoreChange);
    },
    [tabId],
  );
  const getSnapshot = useCallback(
    () => (tabId ? getBrowserTabAutomationFeedback(tabId) : IDLE_FEEDBACK),
    [tabId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useBrowserTabControlled(tabId: string | null | undefined): boolean {
  return useBrowserTabAutomationFeedback(tabId).controlled;
}
