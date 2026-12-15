import { BrowserWindow } from 'electron';

import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { upsertRecentWorkdir } from '../localDb/ipc/recentWorkdirs.js';
import {
  validateExistingLocalProjectDirectory,
  validateLocalProjectDirectory,
} from '../mcp-integrations/createProject.js';
import { loadSidebarSettingsSnapshot, restoreLocalProjectVisibility } from '../sidebarSettingsStore.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { readImProjectCatalog } from './projectCatalogCore.js';
import type { ProjectCatalogSnapshot } from './projectWorkspaceSync.js';

export function loadImProjectCatalog(): Promise<ProjectCatalogSnapshot | null> {
  return readImProjectCatalog(() => loadSidebarSettingsSnapshot().hiddenProjectKeys);
}

export type RegisterImProjectResult =
  | { ok: true; workingDir: string }
  | { ok: false; errorCode: string; message: string };

export async function registerImProjectDirectory(
  directory: string,
  options: { requireExisting?: boolean } = {},
): Promise<RegisterImProjectResult> {
  const lexical = validateLocalProjectDirectory(directory);
  if (!lexical.ok) return lexical;
  const client = tryGetDbClient();
  if (!client || isAppSessionBoundaryPending()) {
    return { ok: false, errorCode: 'HOST_NOT_READY', message: 'Cindy project storage is not ready.' };
  }
  const owner = getActiveDataOwnerPushStamp();
  try {
    const physical = await validateExistingLocalProjectDirectory(lexical.workingDir);
    if (!physical.ok) return physical;
  } catch {
    if (options.requireExisting !== false) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Directory does not exist.' };
    }
  }
  if (tryGetDbClient() !== client || isAppSessionBoundaryPending()) {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'The active Cindy account changed.' };
  }
  if (!(await upsertRecentWorkdir(lexical.workingDir, Date.now(), process.platform, client))) {
    return { ok: false, errorCode: 'INTERNAL', message: 'Could not register the project directory.' };
  }
  await restoreLocalProjectVisibility(lexical.workingDir, owner);
  for (const window of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(window)) continue;
    try {
      window.webContents.send('local-db:recent-workdirs:changed', { path: lexical.workingDir }, owner);
    } catch {
    }
  }
  return { ok: true, workingDir: lexical.workingDir };
}
