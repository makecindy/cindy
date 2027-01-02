import { legacySessionWorktreeSize, readSessionWorktreeSize } from './sessionWorktreeSizeCore.js';
import { readSessionUnmergedStatus, UNMERGED_REQUEST_BUDGET_MS } from './sessionUnmergedCore.js';
import { controlWorktreeDependencies, readWorktreeDependencyStatus } from './dependencyPrepCore.js';
import { parseWorktreeDependencyControl, WORKTREE_DEPENDENCY_CHANNELS } from '../../shared/worktreeDependencies.js';
import { checkoutAdvice, detectCwdReply } from './checkoutAdviceCore.js';
import { GitExecError } from './gitExec.js';
import { resolveRepositoryTrust } from './repositoryTrustCore.js';
import { createWorktreeCreateProgressEmitter } from './createProgressThrottleCore.js';
import path from 'node:path';
import { createCheckoutHandler } from './checkoutHandler';
import type { CheckoutActivity } from './checkout';
import { readOriginDefaultBranch } from './branchSync';
import { createBranchSyncHandlers } from './branchSyncHandlers';
import originalFs from 'original-fs';
import { readRegisteredWorkspaceClutter } from './workspaceClutter';
import { admitWorktreeViewPaths, CURRENT_WORKTREE_SIZE_BUDGET_MS, boundedWorktreeProbeSignal, beginWorktreeProbeDemand, cancelWorktreeProbeDemand, withWorktreeProbeEntry } from './worktreeProbeDemand.js';
import { configureWorktreeCleanupFs, configureWorktreeCleanupRuntimeGuard, legacyWorktreeCandidates, legacyWorktreeOverview, readCandidateWorktreeSize, readWorktreeDiskSnapshot } from './idleWorktreeCleanup';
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
import { getUserDataDir } from '../userDataPath';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';

import { BrowserWindow, ipcMain as ipcMainType, type IpcMain, shell } from 'electron';
import './WorktreeManagerPorts.desktop.js';
configureWorktreeCleanupFs(originalFs.promises);
configureWorktreeCleanupRuntimeGuard(withLegacyWorktreeRuntimeGuard);
import { readAgentSparseProfiles } from './agentSparseProfiles.js';
import * as WorktreeManager from './WorktreeManager';
import * as worktreeStore from './worktreeStore';
import {
  readWorktreeBaseStatusFromMeta,
  refreshWorktreeBaseForSession,
} from './baseRefreshCore.js';
import { getWorktreeRestoreStatus, restoreWorktreeForSession } from './restore';
import { captureLocalSshDocument, generateDocumentWorktreeName } from '../remote-ssh/sshConnectedPathCore.js';
import { createLogger } from '../logger';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate';
import { WORKTREE_PROVISIONING_CHANNELS } from '../../shared/worktreeProvisioning';
import { isWorktreeUnmergedStatusRequest } from '../../shared/worktreeUnmerged';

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
  fetchRemoteBranchDetailed,
  refreshSelectedDefaultSourceDetailed,
  resolveExplicitSourceRef,
  resolveFreshSourceBranch,
  type ExplicitSourceResolution,
  type FetchRemoteBranchOutcome,
  type FreshSourceResolution,
} from './freshBase';
export {
  getWorktreeBaseStatusForSession,
  readWorktreeBaseStatusFromMeta,
  refreshWorktreeBaseForSession,
  type RefreshWorktreeBasePorts,
} from './baseRefreshCore.js';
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
  const readClutterSummary = async (event: Electron.IpcMainInvokeEvent, input: unknown, includeSizeTimestamp: boolean) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid repository path');
    }
    const owner = getCurrentDbClientSnapshot();
    const refs = await owner?.client.query<{ id: string; status: string; projectDir: string | null; worktreePath: string | null }>(
      'SELECT id, status, project_dir AS projectDir, worktree_path AS worktreePath FROM sessions WHERE remote_host_id IS NULL',
    ).catch(() => []);
    const summary = await readRegisteredWorkspaceClutter(
      baseRepo, worktreeStore.readWorktreesForRead(getUserDataDir())
        .filter(entry => !entry.ownerStamp || entry.ownerStamp.dataOwnerId === owner?.userId),
      owner === getCurrentDbClientSnapshot() ? refs ?? [] : [],
    );
    if (includeSizeTimestamp) return summary;
    const { countsPartial: _partial, measuredCount: _count, sizeMeasuredAt: _time, ...legacy } = summary;
    return { ...legacy, tier: 'healthy' as const };
  };
  ipcMain.handle('worktree:workspace-clutter-summary', (event, input) => readClutterSummary(event, input, false));
  ipcMain.handle('worktree:workspace-clutter-summary:v2', (event, input) => readClutterSummary(event, input, false));
  ipcMain.handle('worktree:workspace-clutter-summary:v3', (event, input) => readClutterSummary(event, input, true));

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

  const storagePage = (raw: unknown) => {
    const input = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
    const currentPath = input.currentPath;
    return {
      cursor: storageViewId(input.cursor),
      currentPath: typeof currentPath === 'string' && currentPath.length <= 32768 && path.isAbsolute(currentPath) && !currentPath.includes('\0') ? currentPath : undefined,
      forceRefresh: input.forceRefresh === true,
    };
  };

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
    const demand = viewId ? beginWorktreeProbeDemand(storageOwner(event), viewId) : boundedWorktreeProbeSignal();
    const listing = withWorktreeProbeEntry('candidates', () => listWorktreeCleanupCandidates(baseRepo, { readRunningSessionPaths }, {
      includeSizeTimestamp, demand, page: { ...storagePage(body), forceRefresh: body.forceRefresh === true || (!viewId && body.refreshSizes === true) },
      sizeMode: viewId ? 'deferred' : 'background',
    }));
    return viewId ? listing.then(result => {
      admitWorktreeViewPaths(storageOwner(event), viewId, result.items.map(item => item.path));
      return result;
    }) : listing;
  };
  ipcMain.handle('worktree:cleanup-candidates', async (event, input) => legacyWorktreeCandidates(await cleanupCandidates(event, input, false)));
  ipcMain.handle('worktree:cleanup-candidates:v2', async (event, input) => legacyWorktreeCandidates(await cleanupCandidates(event, input, true)));
  ipcMain.handle('worktree:cleanup-candidates:v3', (event, input) => cleanupCandidates(event, input, true));

  ipcMain.handle('worktree:candidate-size:v1', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Worktree size is local only');
    assertTrustedAppRendererEvent(event);
    const query = requireObject(input);
    const viewId = storageViewId(query.viewId);
    const directory = requireString(query.path, 'path');
    if (!viewId || !path.isAbsolute(directory) || directory.length > 32768 || directory.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid worktree size request');
    }
    return readCandidateWorktreeSize(storageOwner(event), { viewId, path: directory, refresh: query.refresh === true });
  });

  const currentSize = async (event: Electron.IpcMainInvokeEvent, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Worktree size is local only');
    assertTrustedAppRendererEvent(event);
    const query = requireObject(input);
    const sessionId = requireString(query.sessionId, 'sessionId');
    const viewId = storageViewId(query.viewId);
    if (!viewId || sessionId.length > 512 || (query.cancel !== undefined && typeof query.cancel !== 'boolean')
      || Object.keys(query).some(key => key !== 'sessionId' && key !== 'viewId' && key !== 'cancel')) {
      throwIpcError('INVALID_PARAMS', 'Invalid worktree size request');
    }
    if (query.cancel === true) {
      cancelWorktreeProbeDemand(storageOwner(event), viewId);
      return null;
    }
    const signal = beginWorktreeProbeDemand(storageOwner(event), viewId, CURRENT_WORKTREE_SIZE_BUDGET_MS);
    const owner = getCurrentDbClientSnapshot();
    const stamp = getActiveDataOwnerPushStamp();
    return withWorktreeProbeEntry('current-size', () => readSessionWorktreeSize(owner, sessionId, signal,
      () => worktreeStore.readWorktreesForRead(getUserDataDir()),
      () => !isAppSessionBoundaryPending() && stamp.dataOwnerId === owner?.userId
        && stamp.ownerGeneration === getActiveDataOwnerPushStamp().ownerGeneration));
  };
  ipcMain.handle('worktree:current-size:v1', async (event, input) => legacySessionWorktreeSize(await currentSize(event, input)));
  ipcMain.handle('worktree:current-size:v2', currentSize);

  ipcMain.handle('worktree:unmerged-status:v1', (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Worktree merge status is local only');
    assertTrustedAppRendererEvent(event);
    if (!isWorktreeUnmergedStatusRequest(input)) throwIpcError('INVALID_PARAMS', 'Invalid worktree merge status request');
    const owner = getCurrentDbClientSnapshot();
    const stamp = getActiveDataOwnerPushStamp();
    return withWorktreeProbeEntry('unmerged-status', () => readSessionUnmergedStatus(
      owner, input, AbortSignal.timeout(UNMERGED_REQUEST_BUDGET_MS), {
        readRegistry: () => worktreeStore.readWorktreesForRead(getUserDataDir()),
        isCurrent: () => !isAppSessionBoundaryPending() && stamp.dataOwnerId === owner?.userId
          && stamp.ownerGeneration === getActiveDataOwnerPushStamp().ownerGeneration,
      },
    ));
  });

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

  const readStorageOverview = (event: Electron.IpcMainInvokeEvent, input: unknown, includeSizeTimestamp: boolean, cacheOnly = false, rawViewId?: unknown, rawRepo?: unknown, rawPage?: unknown, scoped = false) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:storage-overview is local only');
    assertTrustedAppRendererEvent(event);
    const viewId = includeSizeTimestamp ? storageViewId(rawViewId) : undefined;
    if (cacheOnly) {
      if (viewId) cancelWorktreeProbeDemand(storageOwner(event), viewId);
      return { repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin' };
    }
    const demand = viewId ? beginWorktreeProbeDemand(storageOwner(event), viewId) : boundedWorktreeProbeSignal();
    const requestedRepo = typeof rawRepo === 'string' && rawRepo.length <= 32768 && path.isAbsolute(rawRepo) && !rawRepo.includes('\0') ? rawRepo : undefined;
    if (scoped && !requestedRepo) return { repos: [], unavailableCount: 1, totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: process.platform === 'darwin' };
    return listWorktreeStorageOverview(undefined, undefined, { includeSizeTimestamp, demand, requestedRepo,
      page: rawPage ? storagePage(rawPage) : { forceRefresh: !viewId && input === true },
      sizeMode: 'background',
    });
  };
  ipcMain.handle('worktree:storage-overview', async (event, input) => legacyWorktreeOverview(await readStorageOverview(event, input, false)));
  ipcMain.handle('worktree:storage-overview:v2', async (event, input, cacheOnly) => legacyWorktreeOverview(await readStorageOverview(event, input, true, cacheOnly === true)));
  ipcMain.handle('worktree:storage-overview:v3', (event, input, cacheOnly, viewId, baseRepo, page) => readStorageOverview(event, input, true, cacheOnly === true, viewId, baseRepo, page, true));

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

  ipcMain.handle(WORKTREE_DEPENDENCY_CHANNELS.STATUS, (event, sessionId: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Dependency preparation is local only');
    assertTrustedAppRendererEvent(event);
    return readWorktreeDependencyStatus(requireString(sessionId, 'sessionId'));
  });

  ipcMain.handle(WORKTREE_DEPENDENCY_CHANNELS.CONTROL, (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Dependency preparation is local only');
    assertTrustedAppRendererEvent(event);
    const request = parseWorktreeDependencyControl(input);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid dependency preparation request');
    return controlWorktreeDependencies(request);
  });

  ipcMain.handle('worktree:detect-cwd', async (_e, req: DetectCwdReq) => {
    try {
      const detected = isDeviceLinkInvoke()
        ? await WorktreeManager.detectCwd(req.cwd, { repairSafeDirectory: false })
        : await WorktreeManager.detectCwd(req.cwd);
      return detectCwdReply(checkoutAdvice(detected));
    } catch {
      throwIpcError('INTERNAL', 'Worktree directory probe failed');
    }
  });

  ipcMain.handle('worktree:repository-trust', async (event, input: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'worktree:repository-trust is local only');
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const cwd = requireString(body.cwd, 'cwd');
    const confirmed = body.confirmedRepository === undefined
      ? undefined
      : requireString(body.confirmedRepository, 'confirmedRepository');
    if (!path.isAbsolute(cwd) || cwd.length > 32768 || cwd.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid directory');
    }
    try {
      return await resolveRepositoryTrust(cwd, confirmed);
    } catch (error) {
      log.warn('repository trust could not be saved', { exitCode: error instanceof GitExecError ? error.exitCode : null });
      throwIpcError('INTERNAL', 'Repository trust could not be saved');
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
    if (isDeviceLinkInvoke() && body.includeDetails === true) {
      const result = await readAgentSparseProfiles(baseRepo);
      if (!result.ok) throwIpcError('INVALID_PARAMS', result.message);
      return result;
    }
    return WorktreeManager.listWorktreeSparseProfiles(baseRepo);
  });

  const isSameOrNestedWorktreePath = (worktreePath: string, candidatePath: string): boolean => {
    const normalize = (raw: string): string => {
      let resolved: string;
      try {
        resolved = originalFs.realpathSync.native(raw);
      } catch {
        resolved = path.resolve(raw);
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const rel = path.relative(normalize(worktreePath), normalize(candidatePath));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  ipcMain.handle('worktree:base-status', (event, sessionId: unknown) => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'worktree:base-status is local only');
    }
    assertTrustedAppRendererEvent(event);
    const id = requireString(sessionId, 'sessionId');
    if (id.length > 512) {
      throwIpcError('INVALID_PARAMS', 'Invalid sessionId');
    }
    const owner = getCurrentDbClientSnapshot();
    const stamp = getActiveDataOwnerPushStamp();
    if (!owner || !stamp.dataOwnerId || stamp.dataOwnerId !== owner.userId || isAppSessionBoundaryPending()) {
      return { state: 'fresh' as const };
    }
    const meta = worktreeStore.getForRead(id);
    if (meta?.ownerStamp?.dataOwnerId && meta.ownerStamp.dataOwnerId !== stamp.dataOwnerId) {
      return { state: 'fresh' as const };
    }
    return readWorktreeBaseStatusFromMeta(meta);
  });

  ipcMain.handle('worktree:refresh-base', async (event, sessionId: unknown) => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'worktree:refresh-base is local only');
    }
    assertTrustedAppRendererEvent(event);
    const id = requireString(sessionId, 'sessionId');
    if (id.length > 512) {
      throwIpcError('INVALID_PARAMS', 'Invalid sessionId');
    }
    const owner = getCurrentDbClientSnapshot();
    const stamp = getActiveDataOwnerPushStamp();
    if (!owner || !stamp.dataOwnerId || stamp.dataOwnerId !== owner.userId || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'Account session boundary is changing');
    }
    const assertWriteAllowed = () => {
      const currentOwner = getCurrentDbClientSnapshot();
      const currentStamp = getActiveDataOwnerPushStamp();
      if (
        isAppSessionBoundaryPending()
        || currentOwner !== owner
        || !currentStamp.dataOwnerId
        || currentStamp.dataOwnerId !== stamp.dataOwnerId
        || currentStamp.ownerGeneration !== stamp.ownerGeneration
      ) {
        throwIpcError('PRECONDITION_FAILED', 'Account session changed during worktree base refresh');
      }
    };
    const initialMeta = worktreeStore.getForRead(id);
    if (
      initialMeta?.ownerStamp?.dataOwnerId
      && initialMeta.ownerStamp.dataOwnerId !== stamp.dataOwnerId
    ) {
      return {
        ok: false as const,
        status: 'fetched-not-fast-forwarded' as const,
        blockedReason: 'no-worktree' as const,
      };
    }
    return refreshWorktreeBaseForSession(id, {
      captureOwnerStamp: () => stamp,
      assertWriteAllowed,
      isTurnRunning: async (_targetId, worktreePath) => {
        assertWriteAllowed();
        const runningPaths = await readRunningSessionPaths();
        assertWriteAllowed();
        if (!runningPaths) return true;
        return runningPaths.some((p) => isSameOrNestedWorktreePath(worktreePath, p));
      },
      onWorktreeChanged: (targetId) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('worktree:changed', { sessionId: targetId });
          }
        }
      },
    });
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
