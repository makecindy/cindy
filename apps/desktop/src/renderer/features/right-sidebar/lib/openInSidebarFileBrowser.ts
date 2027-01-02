import { addTab, ensureHydrated, getBucket, patchTabState, setActiveTab } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRevealSessionTab } from '../globalTabs';

export async function openDirInSidebarFileBrowser(
  sessionId: string,
  relDirPath: string,
): Promise<void> {
  const routeResult = await routeSidebarCommand({
    type: 'open-file-browser',
    sessionId,
    relPath: relDirPath,
    targetKind: 'directory',
  });
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return;
    requestRightSidebarVisibility('open', { sessionId });
    return;
  }
  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((t) => t.kind === 'file-browser');
  if (existing) {
    if (bucket.activeTabId !== existing.id) {
      await setActiveTab(sessionId, existing.id);
    }
    await patchTabState(sessionId, existing.id, (current) => {
      const base =
        typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : {};
      const nonce = typeof base.revealDirNonce === 'number' ? base.revealDirNonce : 0;
      return { ...base, revealDirPath: relDirPath, revealDirNonce: nonce + 1 };
    });
    requestRevealSessionTab(sessionId, existing.id);
  } else {
    const tab = await addTab(sessionId, 'file-browser', {
      selectedFilePath: null,
      revealDirPath: relDirPath,
      revealDirNonce: 1,
    });
    requestRevealSessionTab(sessionId, tab.id);
  }
  requestRightSidebarVisibility('open', { sessionId });
}

export function normalizeRelFilePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
}

export async function openFileInSidebarFileBrowser(
  sessionId: string,
  relFilePath: string,
): Promise<boolean> {
  const routeResult = await routeSidebarCommand({
    type: 'open-file-browser',
    sessionId,
    relPath: relFilePath,
    targetKind: 'file',
  });
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return routeResult === 'queued';
    requestRightSidebarVisibility('open', { sessionId });
    return true;
  }
  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const targetPath = normalizeRelFilePath(relFilePath);
  const existing = bucket.tabs.find((t) => {
    if (t.kind !== 'file-browser') return false;
    const state = t.state;
    if (typeof state !== 'object' || state === null) return false;
    const selected = (state as Record<string, unknown>).selectedFilePath;
    return typeof selected === 'string' && normalizeRelFilePath(selected) === targetPath;
  });
  if (existing) {
    if (bucket.activeTabId !== existing.id) {
      await setActiveTab(sessionId, existing.id);
    }
    await patchTabState(sessionId, existing.id, (current) => {
      const base =
        typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : {};
      const nonce = typeof base.revealFileNonce === 'number' ? base.revealFileNonce : 0;
      return {
        ...base,
        revealFilePath: relFilePath,
        revealFileNonce: nonce + 1,
      };
    });
    requestRevealSessionTab(sessionId, existing.id);
  } else {
    const tab = await addTab(sessionId, 'file-browser', {
      selectedFilePath: relFilePath,
      revealFilePath: relFilePath,
      revealFileNonce: 1,
    });
    requestRevealSessionTab(sessionId, tab.id);
  }
  requestRightSidebarVisibility('open', { sessionId });
  return true;
}

export async function openExternalFileInSidebarFileBrowser(
  sessionId: string,
  absFilePath: string,
): Promise<boolean> {
  const routeResult = await routeSidebarCommand({
    type: 'open-file-browser',
    sessionId,
    absPath: absFilePath,
    targetKind: 'external-file',
  });
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return routeResult === 'queued';
    requestRightSidebarVisibility('open', { sessionId });
    return true;
  }
  await ensureHydrated(sessionId);
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((t) => t.kind === 'file-browser');
  if (existing) {
    if (bucket.activeTabId !== existing.id) {
      await setActiveTab(sessionId, existing.id);
    }
    await patchTabState(sessionId, existing.id, (current) => {
      const base =
        typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : {};
      const nonce = typeof base.externalFileNonce === 'number' ? base.externalFileNonce : 0;
      return {
        ...base,
        externalFilePath: absFilePath,
        externalFileNonce: nonce + 1,
      };
    });
  } else {
    const tab = await addTab(sessionId, 'file-browser', {
      selectedFilePath: null,
      externalFilePath: absFilePath,
      externalFileNonce: 1,
    });
    requestRevealSessionTab(sessionId, tab.id);
  }
  if (existing) requestRevealSessionTab(sessionId, existing.id);
  requestRightSidebarVisibility('open', { sessionId });
  return true;
}
