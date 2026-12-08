import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.js';
import {
  loadSidebarSettingsSnapshot,
  savePinnedOrder,
  setMainViewHidden,
  setProjectHidden,
} from '../../desktop/src/main/sidebarSettingsStoreCore.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';

export interface SidebarSettingsValue {
  pinnedOrder: string[];
  hiddenProjectKeys: string[];
  hiddenMainViewGhostIds: string[];
}

export async function applySidebarSettingsChange(raw: unknown): Promise<SidebarSettingsValue> {
  const change = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const owner = getActiveDataOwnerPushStamp();
  if (!owner.dataOwnerId || change.dataOwnerId !== owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'sidebar change was made for another account');
  }
  if (change.op === 'pinnedOrder') {
    await savePinnedOrder({ ...owner, mutation: change.mutation });
  } else if (change.op === 'projectHidden') {
    await setProjectHidden({ ...owner, projectKey: change.projectKey, hidden: change.hidden });
  } else if (change.op === 'mainViewHidden') {
    await setMainViewHidden({ ...owner, ghostId: change.ghostId, hidden: change.hidden });
  } else {
    throwIpcError('INVALID_PARAMS', 'sidebar settings accept one change at a time; reload the page');
  }
  const { pinnedOrder, hiddenProjectKeys, hiddenMainViewGhostIds } = loadSidebarSettingsSnapshot();
  return { pinnedOrder, hiddenProjectKeys, hiddenMainViewGhostIds };
}
