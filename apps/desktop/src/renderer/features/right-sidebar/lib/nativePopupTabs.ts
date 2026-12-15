const byTabId = new Map<string, { surfaceId: string; sessionId: string }>();
const bySurfaceId = new Map<string, { tabId: string; sessionId: string }>();

export function registerNativePopupTab(tabId: string, sessionId: string, surfaceId: string): void {
  byTabId.set(tabId, { surfaceId, sessionId });
  bySurfaceId.set(surfaceId, { tabId, sessionId });
}

export function findNativePopupTabBySurface(
  surfaceId: string,
): { tabId: string; sessionId: string } | null {
  return bySurfaceId.get(surfaceId) ?? null;
}

export function findNativePopupSurfaceForTab(
  tabId: string,
): { surfaceId: string; sessionId: string } | null {
  return byTabId.get(tabId) ?? null;
}

export function closeNativePopupForTab(tabId: string): void {
  const entry = byTabId.get(tabId);
  if (!entry) return;
  byTabId.delete(tabId);
  bySurfaceId.delete(entry.surfaceId);
  const api = typeof window !== 'undefined' ? window.electronAPI?.rsbNativePopup : undefined;
  if (!api) return;
  void api.close({ surfaceId: entry.surfaceId }).catch(() => {
  });
}

export function _resetNativePopupTabsForTests(): void {
  byTabId.clear();
  bySurfaceId.clear();
}
