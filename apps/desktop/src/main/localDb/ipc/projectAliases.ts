import { readBranchPrefixes } from '../../projectBranchPrefixStore.js';
import { rendererProjectRequest } from '../../projectConfirmation.desktop.js';
import { inspectProjectFolder, projectCreationRootDetails } from '../../projectCreation.js';
import { readProjectDirectories } from '../../projectDirectoryStore.js';
import { resolveAutomaticProjectIcon } from '../../projectAutomaticIcon.desktop.js';
import type { ProjectIconCache } from '../../projectIconCache.js';
import { readProjectIconImage, updateProjectInfo as updateProjectInfoCore } from '../../projectInfoCore.js';
import {
  cancelProjectImport,
  dismissProjectImport,
  listProjectImports,
  subscribeProjectImportRegistered,
  subscribeProjectImportsChanged,
} from '../../projectImportCore.js';
import { readProjectIcons } from '../../projectIconStore.js';
import { readMutedProjects } from '../../projectNotificationMuteStore.js';
import {
  PROJECT_SETTINGS_SET_CHANNEL,
  PROJECT_ICON_IMAGE_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_CHANGED_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import { BrowserWindow, ipcMain } from 'electron';
import * as core from './projectAliasesCore.js';
import {
  HOST_PROJECT_SETTINGS_VERSION,
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_ALIASES_CHANGED_CHANNEL,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';

import type { ProjectAlias } from '../../../shared/projectAliases.js';
import { emitProjectCatalogChanged } from '../../projectCatalogEvents.js';
import type { DbClient } from '../client/DbClient.js';
import { getDbClient } from '../client/current';
import { requireObject, throwIpcError } from '../../utils/ipcValidate';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
  type DataOwnerBroadcastScope,
} from '../../device-link/broadcast-tap.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import type { ProjectInfoAuthorization } from '../../projectInfoAuthorization.js';

type ProjectIconCacheResolver = Pick<ProjectIconCache, 'resolveImage' | 'resolveAutoIcon'>;

let projectIconCacheResolver: ProjectIconCacheResolver | null = null;

export function setProjectIconCacheResolver(resolver: ProjectIconCacheResolver | null): void {
  projectIconCacheResolver = resolver;
}

export function broadcastProjectAliasesChanged(scope: DataOwnerBroadcastScope): void {
  if (!isDataOwnerBroadcastScopeCurrent(scope)) return;
  emitProjectCatalogChanged();
  for (const w of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(w)) {
      w.webContents.send(PROJECT_ALIASES_CHANGED_CHANNEL, {}, scope.ownerStamp);
    }
  }
  tapWindowBroadcast(PROJECT_ALIASES_CHANGED_CHANNEL, {}, scope.ownerStamp);
}

export async function listProjectAliases(client: DbClient = getDbClient()): Promise<ProjectAlias[]> {
  const scope = captureDataOwnerBroadcastScope();
  const rows = await core.listProjectAliases(client);
  if (!isDataOwnerBroadcastScopeCurrent(scope)) throwIpcError('NOT_FOUND', 'Owner changed');
  return rows;
}

export async function readHostProjectAliasesSnapshot(previewName?: unknown): Promise<HostProjectAliasesSnapshot> {
  const scope = captureDataOwnerBroadcastScope();
  const rows = await listProjectAliases().catch((error: unknown) => {
    if (!isDataOwnerBroadcastScopeCurrent(scope)) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during project alias read');
    }
    throw error;
  });
  if (!isDataOwnerBroadcastScopeCurrent(scope)) {
    throwIpcError('PRECONDITION_FAILED', 'active account changed during project alias read');
  }
  const { path: creationRoot, source: creationRootSource } = await projectCreationRootDetails();
  const folderAvailability = previewName === undefined ? undefined : await inspectProjectFolder(previewName, creationRoot);
  if (!isDataOwnerBroadcastScopeCurrent(scope)) throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  const worktreeBranchPrefixes = readBranchPrefixes();
  const mutedProjects = readMutedProjects();
  return {
    aliases: rows
      .filter((row) => row.projectKey.startsWith('local:') || row.projectKey.startsWith('remote:'))
      .map(({ projectKey, alias }) => ({ projectKey, alias })),
    icons: Object.fromEntries(Object.entries(readProjectIcons()).filter(([key]) => !key.startsWith('device:'))),
    settingsSupported: true,
    settingsVersion: HOST_PROJECT_SETTINGS_VERSION,
    creationRoot,
    creationRootSource,
    ...(folderAvailability && { folderAvailability }),
    directories: readProjectDirectories(),
    ...(Object.keys(worktreeBranchPrefixes).length ? { worktreeBranchPrefixes } : {}),
    ...(mutedProjects.length > 0 ? { mutedProjects } : {}),
    platform: process.platform,
    ...(scope.ownerStamp ? { ownerStamp: scope.ownerStamp } : {}),
  };
}

export async function upsertProjectAlias(...args: Parameters<typeof core.upsertProjectAlias>): Promise<ProjectAlias | null> {
  const scope = captureDataOwnerBroadcastScope();
  const result = await core.upsertProjectAlias(...args);
  broadcastProjectAliasesChanged(scope);
  return result;
}

export async function deleteProjectAlias(
  projectKeyRaw: unknown,
  localPlatform: NodeJS.Platform = process.platform,
): Promise<void> {
  await upsertProjectAlias(projectKeyRaw, '', localPlatform);
}

export async function updateProjectInfo(
  input: unknown,
  authorization?: ProjectInfoAuthorization,
): Promise<HostProjectAliasesSnapshot> {
  const scope = captureDataOwnerBroadcastScope();
  const result = await updateProjectInfoCore(input, authorization);
  if (!result.importJob) {
    broadcastProjectAliasesChanged(scope);
    const body = requireObject(input, 'input');
    if (body.create === true && isDataOwnerBroadcastScopeCurrent(scope)) {
      for (const window of BrowserWindow.getAllWindows()) {
        if (isTrustedAppRendererWindow(window))
          window.webContents.send('local-db:recent-workdirs:changed', {}, scope.ownerStamp);
      }
      tapWindowBroadcast('local-db:recent-workdirs:changed', {}, scope.ownerStamp);
    }
  }
  return result;
}

let projectImportSubscriptionsRegistered = false;

export function registerProjectAliasesIpc(): void {
  if (!projectImportSubscriptionsRegistered) {
    projectImportSubscriptionsRegistered = true;
    subscribeProjectImportsChanged(({ ownerStamp, jobs }) => {
      const scope = captureDataOwnerBroadcastScope();
      if (
        !scope.ownerStamp ||
        scope.ownerStamp.dataOwnerId !== ownerStamp.dataOwnerId ||
        scope.ownerStamp.ownerGeneration !== ownerStamp.ownerGeneration
      ) {
        return;
      }
      for (const window of BrowserWindow.getAllWindows()) {
        if (isTrustedAppRendererWindow(window)) {
          window.webContents.send(PROJECT_IMPORTS_CHANGED_CHANNEL, { jobs }, ownerStamp);
        }
      }
      tapWindowBroadcast(PROJECT_IMPORTS_CHANGED_CHANNEL, { jobs }, ownerStamp);
    });
    subscribeProjectImportRegistered(({ ownerStamp }) => {
      const scope = captureDataOwnerBroadcastScope();
      if (
        !scope.ownerStamp ||
        scope.ownerStamp.dataOwnerId !== ownerStamp.dataOwnerId ||
        scope.ownerStamp.ownerGeneration !== ownerStamp.ownerGeneration
      ) {
        return;
      }
      broadcastProjectAliasesChanged(scope);
      if (isDataOwnerBroadcastScopeCurrent(scope)) {
        for (const window of BrowserWindow.getAllWindows()) {
          if (isTrustedAppRendererWindow(window)) {
            window.webContents.send('local-db:recent-workdirs:changed', {}, scope.ownerStamp);
          }
        }
        tapWindowBroadcast('local-db:recent-workdirs:changed', {}, scope.ownerStamp);
      }
    });
  }
  ipcMain.handle('sidebar-settings:get-project-auto-icon', (event, input: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return resolveAutomaticProjectIcon(input);
  });
  ipcMain.handle(PROJECT_ICON_IMAGE_CHANNEL, (event, input: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return readProjectIconImage(input);
  });
  ipcMain.handle('sidebar-settings:resolve-cached-project-icon-image', (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input, 'input');
    const projectKey = typeof body.projectKey === 'string' && body.projectKey.length <= 4096 ? body.projectKey : '';
    const icon = typeof body.icon === 'string' && body.icon.length <= 256 ? body.icon : '';
    const deviceId = body.deviceId === undefined || body.deviceId === null
      ? null
      : typeof body.deviceId === 'string' && body.deviceId.length <= 200
        ? body.deviceId
        : undefined;
    if (!projectKey || !icon || deviceId === undefined) {
      throwIpcError('INVALID_PARAMS', 'Invalid cached project icon image request');
    }
    if (!projectIconCacheResolver) return null;
    return projectIconCacheResolver.resolveImage({
      deviceId,
      projectKey,
      icon,
      fetch: body.fetch !== false,
    });
  });
  ipcMain.handle('sidebar-settings:resolve-cached-project-auto-icon', (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input, 'input');
    const projectKey = typeof body.projectKey === 'string' && body.projectKey.length <= 4096 ? body.projectKey : '';
    const deviceId = body.deviceId === undefined || body.deviceId === null
      ? null
      : typeof body.deviceId === 'string' && body.deviceId.length <= 200
        ? body.deviceId
        : undefined;
    if (!projectKey || deviceId === undefined) {
      throwIpcError('INVALID_PARAMS', 'Invalid cached project auto icon request');
    }
    if (!projectIconCacheResolver) return null;
    return projectIconCacheResolver.resolveAutoIcon({
      deviceId,
      projectKey,
      fetch: body.fetch !== false,
    });
  });
  ipcMain.handle(PROJECT_SETTINGS_SET_CHANNEL, (event, input: unknown) => {
    if (isDeviceLinkInvoke()) return updateProjectInfo(input, { kind: 'host' });
    return updateProjectInfo(input, rendererProjectRequest(event, input));
  });
  ipcMain.handle(PROJECT_IMPORTS_LIST_CHANNEL, (event) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return listProjectImports();
  });
  ipcMain.handle(PROJECT_IMPORTS_CANCEL_CHANNEL, (event, input: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return cancelProjectImport(input);
  });
  ipcMain.handle(PROJECT_IMPORTS_DISMISS_CHANNEL, (event, input: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return dismissProjectImport(input);
  });
  ipcMain.handle(PROJECT_ALIASES_GET_CHANNEL, async (event, input?: { previewName?: unknown }) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return readHostProjectAliasesSnapshot(input?.previewName);
  });
  ipcMain.handle('local-db:project-aliases:list', async () => {
    const rows = await listProjectAliases();
    return isDeviceLinkInvoke()
      ? rows.filter(row => row.projectKey.startsWith('local:') || row.projectKey.startsWith('remote:'))
      : rows;
  });

  ipcMain.handle('local-db:project-aliases:set', async (_event, input: unknown) => {
    const body = requireObject(input, 'input');
    return upsertProjectAlias(body.projectKey, body.alias);
  });

  ipcMain.handle('local-db:project-aliases:delete', async (_event, projectKeyRaw: unknown) => {
    await deleteProjectAlias(projectKeyRaw);
  });
}
