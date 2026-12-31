import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const externalFilePathByTabId = new Map<string, string>();
let trackedOwner: DataOwnerGeneration = getDataOwnerGeneration();

function syncOwnerScope(): void {
  const current = getDataOwnerGeneration();
  if (
    trackedOwner.dataOwnerId === current.dataOwnerId &&
    trackedOwner.generation === current.generation
  ) {
    return;
  }
  trackedOwner = current;
  externalFilePathByTabId.clear();
}

subscribeDataOwnerGeneration(() => {
  syncOwnerScope();
});

export function setTabExternalFilePath(tabId: string, absPath: string | null): void {
  syncOwnerScope();
  if (!tabId) return;
  if (absPath) {
    externalFilePathByTabId.set(tabId, absPath);
  } else {
    externalFilePathByTabId.delete(tabId);
  }
}

export function getTabExternalFilePath(tabId: string): string | null {
  syncOwnerScope();
  return externalFilePathByTabId.get(tabId) ?? null;
}

export function clearTabExternalFilePath(tabId: string, expectedAbsPath?: string): void {
  syncOwnerScope();
  if (!tabId) return;
  if (expectedAbsPath !== undefined && externalFilePathByTabId.get(tabId) !== expectedAbsPath) {
    return;
  }
  externalFilePathByTabId.delete(tabId);
}

export function _resetExternalFileTabsForTests(): void {
  trackedOwner = getDataOwnerGeneration();
  externalFilePathByTabId.clear();
}
