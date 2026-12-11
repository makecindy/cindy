import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { browserWebviewPool } from './browserWebviewPool';
import { getBucket, getSingleTabSnapshot, getTabSnapshot } from '../store';

export async function mergeSidebarWindowBack(
  sessionId: string | null | undefined,
  tabId?: string,
): Promise<void> {
  if (isSidebarTabWindow()) {
    if (!tabId) return;
    const snapshot = getSingleTabSnapshot(sessionId, tabId);
    if (
      sessionId &&
      getBucket(sessionId).tabs.some((t) => t.id === tabId && t.kind === 'web-browser')
    ) {
      browserWebviewPool.release(tabId);
    }
    await window.electronAPI.sidebarTabWindow?.mergeBack?.({ tabId, snapshot });
    return;
  }
  const snapshot = getTabSnapshot(sessionId);
  const handoff = snapshot ? { snapshots: [snapshot] } : undefined;
  await window.electronAPI.rightSidebarWindow.setDetached(false, handoff);
}
