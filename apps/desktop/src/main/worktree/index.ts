import { checkoutAdvice } from './checkoutAdviceCore.js';
import { createWorktreeCreateProgressEmitter } from './createProgressThrottleCore.js';
import path from 'node:path';
import { createCheckoutHandler } from './checkoutHandler';
import type { CheckoutActivity } from './checkout';
import { readOriginDefaultBranch } from './branchSync';
import { createBranchSyncHandlers } from './branchSyncHandlers';
import originalFs from 'original-fs';
import { readWorkspaceClutterSummary } from './workspaceClutter';
import { beginWorktreeProbeDemand, cancelWorktreeProbeDemand, withWorktreeProbeEntry } from './worktreeProbeDemand.js';
import { configureWorktreeCleanupFs, configureWorktreeCleanupRuntimeGuard, readWorktreeDiskSnapshot } from './idleWorktreeCleanup';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import './autoCleanupPolicyStore.desktop.js';
import {
  cleanupIdleWorktrees,
  getWorktreeAutoCleanupPolicy,
  listWorktreeCleanupCandidates,
  listWorktreeStorageOverview,
  runIdleWorktreeAutoCleanupIfEnabled,
  scheduleIdleWorktreeAutoCleanupAfterPolicyChange,
  setWorktreeAutoCleanupPolicy,
} from './idleWorktreeCleanup';
import { openMultiboxUi } from './multibox';
import { parseWorktreeCleanup, parseWorktreePolicy, retryWorktreeProvisioning } from './worktreeMaintenanceInputCore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../device-link/invoke-context';
import { registerDeviceLinkInvokeHandler } from '../device-link/invoke-registry';
import { isHostClientMode } from '../host-client-mode';
import { readMobileWorktreeBranches } from '../device-link/mobileWorktreeBranches';
import { isDesktopPlatform } from '../device-link/controllerPlatform';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';

import { ipcMain as ipcMainType, type IpcMain, shell } from 'electron';
import './WorktreeManagerPorts.desktop.js';
configureWorktreeCleanupFs(originalFs.promises);
configureWorktreeCleanupRuntimeGuard(withLegacyWorktreeRuntimeGuard);
import * as WorktreeManager from './WorktreeManager';
import * as worktreeStore from './worktreeStore';
import { getWorktreeRestoreStatus, restoreWorktreeForSession } from './restore';
import { captureLocalSshDocument, generateDocumentWorktreeName } from '../remote-ssh/sshConnectedPathCore.js';
import { createLogger } from '../logger';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate';
import { WORKTREE_PROVISIONING_CHANNELS } from '../../shared/worktreeProvisioning';

const log = createLogger('worktree');

import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  DetectCwdReq,
  ListBranchesReq,
  RevealReq,
  SuggestNameReq,
} from './types';
import { isInSystemTemporaryDirectory } from './temporaryLocation';

async function withTemporaryLocation(resp: CreateWorktreeResp): Promise<CreateWorktreeResp> {
  if (!resp.ok || !(await isInSystemTemporaryDirectory(resp.meta.baseRepo))) return resp;
  return { ...resp, temporaryLocation: true };
}

export * as WorktreeManager from './WorktreeManager';
export * as WorktreePool from './WorktreePool';
export * as worktreeStore from './worktreeStore';
export {
  resolveExplicitSourceRef,
  resolveFreshSourceBranch,
  type ExplicitSourceResolution,
  type FreshSourceResolution,
} from './freshBase';
export {
  recycleWorktreeForRemovedSession,
  reconcileWorktreesForDeletedSessions,
} from './sessionRemovalRecycle';
export { runIdleWorktreeAutoCleanupIfEnabled } from './idleWorktreeCleanup';
export { reconcilePendingSafeDirectoryCleanups } from './WorktreeManager';
export { startMultiboxAutoUpdate, stopMultiboxAutoUpdate } from './multiboxAutoUpdate';
export { configureWorktreeStoreDbSync } from './worktreeStoreCore.js';
export {
  ensureAttachedWorktreeReadyForSession,
  getWorktreeRestoreStatus,
  getManagedWorktreeReadinessForSession,
  restoreMissingManagedWorktreeForSession,
  restoreWorktreeForSession,
  setWorktreeFreshStartListener,
  type AttachedWorktreeReadiness,
  type WorktreeRestoreStatus,
  type WorktreeRestoreResult,
} from './restore';
export * from './types';

export function registerWorktreeIpc(
  ipcMain: IpcMain = ipcMainType,
  listActivity: () => Promise<CheckoutActivity[]> = async () => [],
): void {
  ipcMain.handle(
    'worktree:checkout',
    createCheckoutHandler({
      assertTrustedAppRendererEvent,
      isDeviceLinkInvoke,
      listActivity,
      getCallerScope: () => {
        const owner = getCurrentDbClientSnapshot();
        return owner
          ? JSON.stringify([
              owner.userId,
              owner.clientEpoch,
              getDeviceLinkInvokeContext()?.controllerDeviceId ?? 'local',
            ])
          : null;
      },
    }),
  );
  const branchSync = createBranchSyncHandlers({
    assertTrustedAppRendererEvent,
    isDeviceLinkInvoke,
    getCallerScope: () => {
      const owner = getCurrentDbClientSnapshot();
      return owner
        ? JSON.stringify([
            owner.userId,
            owner.clientEpoch,
            getDeviceLinkInvokeContext()?.controllerDeviceId ?? 'local',
          ])
        : null;
    },
  });
  ipcMain.handle('worktree:branch-sync-status', branchSync.status);
  ipcMain.handle('worktree:sync-branch', branchSync.sync);
  const readClutterSummary = (event: Electron.IpcMainInvokeEvent, input: unknown, includeSizeTimestamp: boolean) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    return withWorktreeProbeEntry('clutter', () => readWorkspaceClutterSummary(baseRepo, { includeSizeTimestamp }));
  };
  ipcMain.handle('worktree:workspace-clutter-summary', (event, input) => readClutterSummary(event, input, false));
  ipcMain.handle('worktree:workspace-clutter-summary:v2', (event, input) => readClutterSummary(event, input, true));

  ipcMain.handle('worktree:open-multibox-ui', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'worktree:open-multibox-ui is local only');
    }
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    return openMultiboxUi(baseRepo);
  });

  const readRunningSessionPaths = async (): Promise<readonly string[] | null> => {
    try {
      const activities = await listActivity();
      return activities
        .filter((activity) => activity.running && !activity.remoteHostId && Boolean(activity.workDir))
        .map((activity) => activity.workDir as string);
    } catch {
      return null;
    }
  };

  const storageOwner = (event: Electron.IpcMainInvokeEvent) => String(event.sender.id);
  const storageViewId = (input: unknown) => typeof input === 'string' && /^[\w-]{1,64}$/.test(input) ? input : undefined;

  const cleanupCandidates = (event: Electron.IpcMainInvokeEvent, input: unknown, includeSizeTimestamp: boolean) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:cleanup-candidates is local only');
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    const viewId = includeSizeTimestamp ? storageViewId(body.viewId) : undefined;
    if (includeSizeTimestamp && body.cacheOnly === true) {
      if (viewId) cancelWorktreeProbeDemand(storageOwner(event), viewId);
      return readWorktreeDiskSnapshot(baseRepo, !viewId);
    }
    const demand = viewId ? beginWorktreeProbeDemand(storageOwner(event), viewId) : undefined;
    return withWorktreeProbeEntry('candidates', () => listWorktreeCleanupCandidates(baseRepo, { readRunningSessionPaths }, {
      includeSizeTimestamp, demand, sizesStale: includeSizeTimestamp && body.sizesStale === true,
      sizeMode: demand ? 'background' : includeSizeTimestamp && body.refreshSizes === true ? 'manual' : 'background',
    }));
  };
  ipcMain.handle('worktree:cleanup-candidates', (event, input) => cleanupCandidates(event, input, false));
  ipcMain.handle('worktree:cleanup-candidates:v2', (event, input) => cleanupCandidates(event, input, true));

  ipcMain.handle('worktree:cleanup-idle', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:cleanup-idle is local only');
    assertTrustedAppRendererEvent(event);
    return cleanupIdleWorktrees(
      parseWorktreeCleanup(input),
      { readRunningSessionPaths },
    );
  });

  ipcMain.handle('worktree:get-auto-cleanup-policy', (event) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:get-auto-cleanup-policy is local only');
    assertTrustedAppRendererEvent(event);
    return getWorktreeAutoCleanupPolicy();
  });

  ipcMain.handle('worktree:set-auto-cleanup-policy', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:set-auto-cleanup-policy is local only');
    assertTrustedAppRendererEvent(event);
    const updated = setWorktreeAutoCleanupPolicy(parseWorktreePolicy(input));
    scheduleIdleWorktreeAutoCleanupAfterPolicyChange();
    return updated;
  });

  const readStorageOverview = (event: Electron.IpcMainInvokeEvent, input: unknown, includeSizeTimestamp: boolean, cacheOnly = false, rawViewId?: unknown, rawRepo?: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:storage-overview is local only');
    assertTrustedAppRendererEvent(event);
    const viewId = includeSizeTimestamp ? storageViewId(rawViewId) : undefined;
    if (cacheOnly) {
      if (viewId) cancelWorktreeProbeDemand(storageOwner(event), viewId);
      return { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin' };
    }
    const demand = viewId ? beginWorktreeProbeDemand(storageOwner(event), viewId) : undefined;
    const requestedRepo = typeof rawRepo === 'string' && rawRepo.length <= 32768 && path.isAbsolute(rawRepo) && !rawRepo.includes('\0') ? rawRepo : undefined;
    return listWorktreeStorageOverview(undefined, undefined, { includeSizeTimestamp, demand, requestedRepo,
      sizeMode: demand ? 'background' : includeSizeTimestamp && input === true ? 'manual' : 'background',
    });
  };
  ipcMain.handle('worktree:storage-overview', (event, input) => readStorageOverview(event, input, false));
  ipcMain.handle('worktree:storage-overview:v2', (event, input, cacheOnly, viewId, baseRepo) => readStorageOverview(event, input, true, cacheOnly === true, viewId, baseRepo));

  ipcMain.handle('worktree:create', (event, req: CreateWorktreeReq) => {
    const context = getDeviceLinkInvokeContext();
    const onProgress =
      !isDeviceLinkInvoke() && req?.sessionId
        ? createWorktreeCreateProgressEmitter((progress) => {
            if (event.sender.isDestroyed()) return;
            event.sender.send(WORKTREE_PROVISIONING_CHANNELS.CREATE_PROGRESS, {
              sessionId: req.sessionId,
              progress,
            });
          })
        : undefined;
    return WorktreeManager.createWorktree(req, {
      refreshDefaultSource: !context || isDesktopPlatform(context.controllerPlatform),
      ...(onProgress ? { onProgress } : {}),
    }).then(withTemporaryLocation);
  });

  ipcMain.handle('worktree:detect-cwd', async (_e, req: DetectCwdReq) => {
    try {
      return checkoutAdvice(await WorktreeManager.detectCwd(req.cwd));
    } catch {
      throwIpcError('INTERNAL', 'Worktree directory probe failed');
    }
  });

  ipcMain.handle('worktree:get-for-session', (_e, sessionId: string) =>
    WorktreeManager.getForSession(sessionId),
  );

  ipcMain.handle('worktree:list-all', () => WorktreeManager.listAll());

  ipcMain.handle('worktree:reveal', async (_e, req: RevealReq) => {
    if (!req?.path || typeof req.path !== 'string') {
      return {
        ok: false,
        error: { kind: 'unknown', message: 'invalid reveal request' },
      };
    }
    const requested = path.resolve(req.path);
    const managed = worktreeStore
      .getAllPaths()
      .map((p) => path.resolve(p));
    if (!managed.includes(requested)) {
      return {
        ok: false,
        error: { kind: 'unknown', message: 'Path not in managed worktrees' },
      };
    }
    try {
      shell.showItemInFolder(requested);
      return { ok: true };
    } catch (err) {
      log.warn(
        'shell.showItemInFolder failed:',
        err instanceof Error ? err.message : String(err),
      );
      return {
        ok: false,
        error: {
          kind: 'unknown',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  });

  ipcMain.handle('worktree:suggest-name', async (_e, req: SuggestNameReq) => ({
    name: await WorktreeManager.suggestName(req.baseRepo),
  }));

  ipcMain.handle('worktree:generate-name', async (event, req: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:generate-name is local only');
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    return generateDocumentWorktreeName(document, req, async () => {
      const { requestAuxiliaryText } = await import('../maker-host/auxiliary-title-one-shot.js');
      return args => requestAuxiliaryText({ ...args, agentKind: 'claude-code', sessionAgentFallback: false });
    });
  });

  ipcMain.handle('worktree:list-branches', async (_e, req: ListBranchesReq) => {
    const branches = await WorktreeManager.listBranches(req.baseRepo);
    const remoteDefaultBranch = await readOriginDefaultBranch(req.baseRepo).catch(() => undefined);
    const remote = await readMobileWorktreeBranches(req.baseRepo);
    return { ...branches, remoteDefaultBranch, ...remote };
  });

  ipcMain.handle('worktree:list-sparse-profiles', async (event, input: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    return WorktreeManager.listWorktreeSparseProfiles(baseRepo);
  });

  ipcMain.handle('worktree:removal-preview', (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return { hasWorktree: false, dirty: false };
    return WorktreeManager.getRemovalPreview(sessionId);
  });

  ipcMain.handle('worktree:restore-status', (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return { state: 'no-worktree' };
    return getWorktreeRestoreStatus(sessionId);
  });

  const restoreChannel = 'worktree:restore-for-session';
  const restore = (sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, message: 'invalid sessionId' };
    }
    return restoreWorktreeForSession(sessionId);
  };
  if (isHostClientMode()) {
    registerDeviceLinkInvokeHandler(restoreChannel, restore);
  } else {
    ipcMain.handle(restoreChannel, (_e, sessionId) => restore(sessionId));
  }

  ipcMain.handle(WORKTREE_PROVISIONING_CHANNELS.LIST, async (event) => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'worktree:provisioning:list is local only');
    }
    assertTrustedAppRendererEvent(event);
    const { getHandoffProvisioningService } = await import('../maker-ipc/register.js');
    const service = getHandoffProvisioningService();
    if (!service) return [];
    await service.reconcileForCurrentOwner().catch(() => undefined);
    return service.listSnapshots();
  });

  ipcMain.handle(WORKTREE_PROVISIONING_CHANNELS.RETRY, async (event, sessionId: unknown) => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'worktree:provisioning:retry is local only');
    }
    assertTrustedAppRendererEvent(event);
    return retryWorktreeProvisioning(sessionId, async () => {
      const { getHandoffProvisioningService } = await import('../maker-ipc/register.js');
      return getHandoffProvisioningService();
    });
  });
}
