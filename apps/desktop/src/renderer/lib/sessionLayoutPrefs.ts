export const RSB_FRACTION_KEY_PREFIX = 'right-sidebar-fraction:';
export const RSB_TREE_WIDTH_KEY_PREFIX = 'rightSidebar.fileBrowser.treeWidth:';
export const RSB_COLLAPSED_KEY_PREFIX = 'right-sidebar-collapsed:';
export const PARTNER_RSB_COLLAPSED_KEY = 'partner-right-sidebar-collapsed';
export const RSB_PREFERRED_WIDTH_KEY_PREFIX = 'right-tabs-preferred-width:';

export const LAST_USED_SUFFIX = 'last';

export const RSB_FRACTION_LAST_KEY = `${RSB_FRACTION_KEY_PREFIX}${LAST_USED_SUFFIX}`;
export const RSB_TREE_WIDTH_LAST_KEY = `${RSB_TREE_WIDTH_KEY_PREFIX}${LAST_USED_SUFFIX}`;

const LEGACY_GLOBAL_KEYS = ['right-sidebar-fraction', 'rightSidebar.fileBrowser.treeWidth'];

export function cleanupSessionLayoutPrefs(sessionId: string): void {
  if (!sessionId) return;
  try {
    localStorage.removeItem(`${RSB_FRACTION_KEY_PREFIX}${sessionId}`);
    localStorage.removeItem(`${RSB_TREE_WIDTH_KEY_PREFIX}${sessionId}`);
    localStorage.removeItem(`${RSB_COLLAPSED_KEY_PREFIX}${sessionId}`);
  } catch {
  }
}

export function cleanupLegacyGlobalKeys(): void {
  try {
    for (const key of LEGACY_GLOBAL_KEYS) localStorage.removeItem(key);
  } catch {
  }
}
