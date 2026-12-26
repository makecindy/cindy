import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { ensureSidebarTabWindowsStateReady } from '@/lib/sidebarTabWindowState';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import type { SidebarReturnPhase } from '../../../../shared/sidebarTabWindow';
import { isTabHostedHere } from './tabHosting';
import { ensureHydrated, getBucket, getSingleTabSnapshot, getTabSnapshot, settleTabStateWrites } from '../store';

async function returnAfterSaving(
  phase: (value: SidebarReturnPhase) => Promise<unknown>,
  commit: () => Promise<boolean>,
): Promise<void> {
  await phase('prepare');
  let committed = false;
  try {
    committed = await commit();
  } finally {
    if (!committed) await phase('cancel').catch(() => {});
  }
}

export async function mergeSidebarWindowBack(
  sessionId: string | null | undefined,
  tabId?: string,
  ready?: Promise<void>,
): Promise<void> {
  if (isSidebarTabWindow()) {
    const mergeBack = window.electronAPI.sidebarTabWindow?.mergeBack;
    if (!tabId || !mergeBack) return;
    if (
      sessionId &&
      getBucket(sessionId).tabs.some((t) => t.id === tabId && t.kind === 'web-browser')
    ) {
      const owner = getDataOwnerGeneration();
      return returnAfterSaving((phase) => mergeBack({ tabId, snapshot: null, phase }), async () => {
        await (ready ?? ensureHydrated(sessionId));
        await settleTabStateWrites(sessionId, tabId);
        if (
          !isDataOwnerGenerationCurrent(owner) ||
          !isTabHostedHere(tabId) ||
          !getBucket(sessionId).tabs.some((tab) => tab.id === tabId)
        ) return false;
        await mergeBack({ tabId, snapshot: getSingleTabSnapshot(sessionId, tabId) });
        return true;
      });
    }
    await mergeBack({ tabId, snapshot: getSingleTabSnapshot(sessionId, tabId) });
    return;
  }
  const sidebar = window.electronAPI.rightSidebarWindow;
  const merge = () => {
    const snapshot = getTabSnapshot(sessionId);
    return sidebar.setDetached(false, snapshot ? { snapshots: [snapshot] } : undefined);
  };
  if (!isSidebarWindow()) {
    await merge();
    return;
  }
  const owner = getDataOwnerGeneration();
  return returnAfterSaving((phase) => sidebar.setDetached(false, undefined, phase), async () => {
    if (sessionId) await ensureHydrated(sessionId);
    await ensureSidebarTabWindowsStateReady();
    await settleTabStateWrites();
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    await merge();
    return true;
  });
}
