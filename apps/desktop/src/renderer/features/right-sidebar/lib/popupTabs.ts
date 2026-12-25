const popupSpawnedTabIds = new Set<string>();

export function markPopupSpawnedTab(tabId: string): void {
  popupSpawnedTabIds.add(tabId);
}

export function isPopupSpawnedTab(tabId: string): boolean {
  return popupSpawnedTabIds.has(tabId);
}

export function unmarkPopupSpawnedTab(tabId: string): void {
  popupSpawnedTabIds.delete(tabId);
}

export function _resetPopupTabsForTests(): void {
  popupSpawnedTabIds.clear();
}
