import { addTab, ensureHydrated, getBucket, patchTabState, setActiveTab } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';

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
  } else {
    await addTab(sessionId, 'file-browser', {
      selectedFilePath: null,
      revealDirPath: relDirPath,
      revealDirNonce: 1,
    });
  }
  requestRightSidebarVisibility('open', { sessionId });
}

export async function openFileInSidebarFileBrowser(
  sessionId: string,
  relFilePath: string,
): Promise<void> {
  const routeResult = await routeSidebarCommand({
    type: 'open-file-browser',
    sessionId,
    relPath: relFilePath,
    targetKind: 'file',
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
      const nonce = typeof base.revealFileNonce === 'number' ? base.revealFileNonce : 0;
      return {
        ...base,
        revealFilePath: relFilePath,
        revealFileNonce: nonce + 1,
      };
    });
  } else {
    await addTab(sessionId, 'file-browser', {
      selectedFilePath: relFilePath,
      revealFilePath: relFilePath,
      revealFileNonce: 1,
    });
  }
  requestRightSidebarVisibility('open', { sessionId });
}

export async function openExternalFileInSidebarFileBrowser(
  sessionId: string,
  absFilePath: string,
): Promise<void> {
  const routeResult = await routeSidebarCommand({
    type: 'open-file-browser',
    sessionId,
    absPath: absFilePath,
    targetKind: 'external-file',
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
      const nonce = typeof base.externalFileNonce === 'number' ? base.externalFileNonce : 0;
      return {
        ...base,
        externalFilePath: absFilePath,
        externalFileNonce: nonce + 1,
      };
    });
  } else {
    await addTab(sessionId, 'file-browser', {
      selectedFilePath: null,
      externalFilePath: absFilePath,
      externalFileNonce: 1,
    });
  }
  requestRightSidebarVisibility('open', { sessionId });
}
