import path from 'node:path';
import { createCheckoutHandler } from './checkoutHandler';
import type { CheckoutActivity } from './checkout';
import { readOriginDefaultBranch } from './branchSync';
import { createBranchSyncHandlers } from './branchSyncHandlers';
import originalFs from 'original-fs';
import { readWorkspaceClutterSummary } from './workspaceClutter';
import { configureWorktreeCleanupFs, configureWorktreeCleanupRuntimeGuard } from './idleWorktreeCleanup';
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
import {
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  WORKTREE_DIRECT_CLEANUP_MAX_PATHS,
} from '../../shared/worktreeWorkspaceClutter';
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
import { generateModelWorktreeName } from './modelName';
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
  ipcMain.handle('worktree:workspace-clutter-summary', (event, input: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    return readWorkspaceClutterSummary(baseRepo);
  });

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

  ipcMain.handle('worktree:cleanup-candidates', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:cleanup-candidates is local only');
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    return listWorktreeCleanupCandidates(baseRepo, { readRunningSessionPaths });
  });

  ipcMain.handle('worktree:cleanup-idle', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:cleanup-idle is local only');
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    const rawPaths = body.paths;
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > WORKTREE_DIRECT_CLEANUP_MAX_PATHS) {
      throwIpcError('INVALID_PARAMS', 'paths must be a non-empty array');
    }
    const paths: string[] = [];
    for (const p of rawPaths) {
      if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 32768 || p.includes('\0')) {
        throwIpcError('INVALID_PARAMS', 'Invalid worktree path');
      }
      paths.push(p);
    }
    const allowUnpushed = body.allowUnpushed === true;
    const force = body.force === true;
    const deleteMergedBranches = body.deleteMergedBranches !== false;
    return cleanupIdleWorktrees(
      { baseRepo, paths, allowUnpushed, force, deleteMergedBranches },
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
    const body = requireObject(input);
    const patch: import('../../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicyPatch = {};
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
      patch.enabled = body.enabled;
    }
    if (body.idleDays !== undefined) {
      if (
        typeof body.idleDays !== 'number' ||
        !(WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS as readonly number[]).includes(body.idleDays)
      ) {
        throwIpcError('INVALID_PARAMS', 'idleDays must be 7, 14, or 30');
      }
      patch.idleDays = body.idleDays as import('../../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupDays;
    }
    if (body.deleteMergedBranches !== undefined) {
      if (typeof body.deleteMergedBranches !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'deleteMergedBranches must be boolean');
      }
      patch.deleteMergedBranches = body.deleteMergedBranches;
    }
    const updated = setWorktreeAutoCleanupPolicy(patch);
    scheduleIdleWorktreeAutoCleanupAfterPolicyChange();
    return updated;
  });

  ipcMain.handle('worktree:storage-overview', (event) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:storage-overview is local only');
    assertTrustedAppRendererEvent(event);
    return listWorktreeStorageOverview();
  });

  ipcMain.handle('worktree:create', (event, req: CreateWorktreeReq) => {
    const context = getDeviceLinkInvokeContext();
    let lastEmitAt = 0;
    let lastPhase: string | undefined;
    let lastPercent: number | undefined;
    const onProgress =
      !isDeviceLinkInvoke() && req?.sessionId
        ? (progress: import('../../shared/worktreeProvisioning').WorktreeProvisioningProgress) => {
            if (event.sender.isDestroyed()) return;
            const now = Date.now();
            const phaseChanged = progress.phase !== lastPhase;
            const completed = progress.percent === 100 && lastPercent !== 100;
            if (!phaseChanged && !completed && now - lastEmitAt < 500) return;
            lastEmitAt = now;
            lastPhase = progress.phase;
            lastPercent = progress.percent;
            event.sender.send(WORKTREE_PROVISIONING_CHANNELS.CREATE_PROGRESS, {
              sessionId: req.sessionId,
              progress,
            });
          }
        : undefined;
    return WorktreeManager.createWorktree(req, {
      refreshDefaultSource: !context || isDesktopPlatform(context.controllerPlatform),
      ...(onProgress ? { onProgress } : {}),
    }).then(withTemporaryLocation);
  });

  ipcMain.handle('worktree:detect-cwd', async (_e, req: DetectCwdReq) => {
    try {
      return await WorktreeManager.detectCwd(req.cwd);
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
    assertTrustedAppRendererEvent(event);
    const taskText = (req as { taskText?: unknown } | null)?.taskText;
    if (typeof taskText !== 'string') return { name: null };
    const { requestAuxiliaryText } = await import('../maker-host/auxiliary-title-one-shot.js');
    const name = await generateModelWorktreeName(taskText, (args) => requestAuxiliaryText({
      ...args,
      agentKind: 'claude-code',
      sessionAgentFallback: false,
    }));
    if (!name) log.info('model worktree name unavailable; keeping the generated name');
    return { name };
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
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    const { getHandoffProvisioningService } = await import('../maker-ipc/register.js');
    const service = getHandoffProvisioningService();
    if (!service) {
      throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning service is not ready');
    }
    return service.retryProvisioning(sessionId.trim());
  });
}
