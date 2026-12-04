/**
 * 分离侧栏窗口「合并回主窗口」的唯一出口。
 *
 * 不可持久化会话(device-link 远程)的 tab 只在本 renderer 内存里,必须随
 * setDetached(false) 交接给主窗;可持久化会话的快照为 null,主窗按 SQLite 重新水合。
 */

import { GHOST_PANEL_DETACH_DEADLINE_MS } from '@cindy/plugin-protocol';

import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import {
  clearGhostPanelDetachPrepared,
  getMountedGhostPanelTabIds,
  hasGhostPanelsForDetach,
  prepareGhostPanelsForDetach,
} from '@/cindy-brain/ghostPanelDetach';
import { browserWebviewPool } from './browserWebviewPool';
import { getBucket, getSingleTabSnapshot, getTabSnapshot } from '../store';

async function readCurrentSidebarSessionId(): Promise<string | null | undefined> {
  const getContext = window.electronAPI?.rightSidebarWindow?.getContext;
  if (typeof getContext !== 'function') return undefined;
  try {
    const ctx = await getContext();
    if (!ctx) return undefined;
    return ctx.available ? ctx.sessionId : null;
  } catch {
    return undefined;
  }
}

/**
 * 在当前分离侧栏 renderer 内完成全部已挂载声明型插件面板的 `will-detach` 握手。
 * 等待期间若切到另一项任务并挂载新面板，则在剩余 1500ms 预算内补发一次握手，
 * 守住总耗时不超过 1500ms 上限。
 */
export async function prepareMountedGhostPanelsForMergeBack(
  onAfterPass?: () => Promise<void> | void,
): Promise<{ waited: boolean; preparedTabIds: string[] }> {
  const startedAt = Date.now();
  const mountedTabIds = getMountedGhostPanelTabIds();
  const preparedTabIds = new Set<string>();
  if (!hasGhostPanelsForDetach(mountedTabIds, { reason: 'merge-back' })) {
    return { waited: false, preparedTabIds: [] };
  }
  for (const id of mountedTabIds) preparedTabIds.add(id);
  await prepareGhostPanelsForDetach(mountedTabIds, { reason: 'merge-back' }).catch(
    () => undefined,
  );
  await onAfterPass?.();

  // 握手期间若主窗切到另一项任务并挂载了新的声明型插件面板,在剩余 1500ms 预算内补发一次握手,
  // 守住总耗时不超过 1500ms 的上限,同时避免新任务的面板未存盘即随窗口销毁;已完成的面板由
  // merge-back 去重窗口自动跳过,不会重复通知。
  const remainingMs = GHOST_PANEL_DETACH_DEADLINE_MS - (Date.now() - startedAt);
  const currentMountedTabIds = getMountedGhostPanelTabIds();
  if (
    remainingMs > 0 &&
    hasGhostPanelsForDetach(currentMountedTabIds, { reason: 'merge-back' })
  ) {
    for (const id of currentMountedTabIds) preparedTabIds.add(id);
    await prepareGhostPanelsForDetach(currentMountedTabIds, {
      reason: 'merge-back',
      deadlineMs: remainingMs,
    }).catch(() => undefined);
    await onAfterPass?.();
  }
  return { waited: true, preparedTabIds: [...preparedTabIds] };
}

export async function mergeSidebarWindowBack(
  sessionId: string | null | undefined,
  tabId?: string,
): Promise<void> {
  // 页签独立窗口:只交回指定的那个页签(不可持久化会话附内存态);窗口清空后 main 关窗。
  if (isSidebarTabWindow()) {
    if (!tabId) return;
    if (hasGhostPanelsForDetach([tabId], { reason: 'merge-back' })) {
      await prepareGhostPanelsForDetach([tabId], { reason: 'merge-back' }).catch(() => undefined);
    }
    const snapshot = getSingleTabSnapshot(sessionId, tabId);
    // 多页签窗口合并回去后窗口往往还在:必须先把这个页签的浏览器 guest 释放掉,否则它在
    // 本窗口后台继续跑,主窗又按同一状态新建一份,两份页面写同一个页签状态。
    if (
      sessionId &&
      getBucket(sessionId).tabs.some((t) => t.id === tabId && t.kind === 'web-browser')
    ) {
      browserWebviewPool.release(tabId);
    }
    try {
      await window.electronAPI.sidebarTabWindow?.mergeBack?.({ tabId, snapshot });
    } catch (err) {
      clearGhostPanelDetachPrepared([tabId]);
      throw err;
    }
    return;
  }

  // 主窗发起的整栏合并（如旁聊创建/重新打开）：分离侧栏面板活在独立子窗口 renderer 中，
  // 通过 main 把 will-detach 握手转发给实际承载面板的分离窗，再执行 setDetached(false)。
  if (
    !isSidebarWindow() &&
    typeof window.electronAPI.rightSidebarWindow?.prepareMergeBack === 'function'
  ) {
    await window.electronAPI.rightSidebarWindow.prepareMergeBack().catch(() => undefined);
    await window.electronAPI.rightSidebarWindow.setDetached(false);
    return;
  }

  let currentSessionId = sessionId;
  const observedSessionIds: string[] = [];
  const recordSessionId = (id: string | null | undefined) => {
    if (id && !observedSessionIds.includes(id)) observedSessionIds.push(id);
  };
  const { preparedTabIds } = await prepareMountedGhostPanelsForMergeBack(async () => {
    const latestSessionId = await readCurrentSidebarSessionId();
    if (latestSessionId !== undefined) {
      currentSessionId = latestSessionId;
      recordSessionId(latestSessionId);
    }
  });

  // 整栏合并会销毁独立侧栏窗口:按等待结束时的当前任务重新生成快照,并附带切换前的原任务快照,
  // 防止等待期间切任务导致新任务或旧任务的不可持久化内存态页签丢失。
  const snapshotSessionIds: string[] = [];
  const pushSnapshotSessionId = (id: string | null | undefined) => {
    if (id && !snapshotSessionIds.includes(id)) snapshotSessionIds.push(id);
  };
  pushSnapshotSessionId(currentSessionId);
  for (const id of observedSessionIds) pushSnapshotSessionId(id);
  pushSnapshotSessionId(sessionId);

  const snapshots = snapshotSessionIds
    .map((id) => getTabSnapshot(id))
    .filter((snapshot): snapshot is NonNullable<typeof snapshot> => snapshot !== null);
  const handoff = snapshots.length > 0 ? { snapshots } : undefined;
  try {
    await window.electronAPI.rightSidebarWindow.setDetached(false, handoff);
  } catch (err) {
    clearGhostPanelDetachPrepared(preparedTabIds);
    throw err;
  }
}
