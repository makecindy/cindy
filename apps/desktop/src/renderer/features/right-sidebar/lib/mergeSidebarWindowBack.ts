import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { browserWebviewPool } from './browserWebviewPool';
import { isTabHostedHere } from './tabHosting';
import { getBucket, getSingleTabSnapshot, getTabSnapshot, settleTabStateWrites } from '../store';

export async function mergeSidebarWindowBack(
  sessionId: string | null | undefined,
  tabId?: string,
): Promise<void> {
  if (isSidebarTabWindow()) {
    if (!tabId) return;
    if (
      sessionId &&
      getBucket(sessionId).tabs.some((t) => t.id === tabId && t.kind === 'web-browser')
    ) {
      const owner = getDataOwnerGeneration();
      await settleTabStateWrites(sessionId, tabId);
      if (
        !isDataOwnerGenerationCurrent(owner) ||
        !isTabHostedHere(tabId) ||
        !getBucket(sessionId).tabs.some((tab) => tab.id === tabId)
      ) return;
      browserWebviewPool.release(tabId);
    }
    const snapshot = getSingleTabSnapshot(sessionId, tabId);
    await window.electronAPI.sidebarTabWindow?.mergeBack?.({ tabId, snapshot });
    return;
  }
  const snapshot = getTabSnapshot(sessionId);
  const handoff = snapshot ? { snapshots: [snapshot] } : undefined;
  await window.electronAPI.rightSidebarWindow.setDetached(false, handoff);
}
