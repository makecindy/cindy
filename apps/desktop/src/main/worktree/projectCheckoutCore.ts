import { ReservationConflictError, WORKTREE_RESERVATION_CONFLICT_MESSAGE } from '@cindy/maker-shared/worktree-paths';
import { writeProjectDocument } from './projectDocumentCore.js';
import path from 'node:path';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { workingDirEquals } from '../../shared/workingDir.js';
import type { ProjectBinding } from './recoveredProjectCore.js';
import { acquireSendToSessionLock, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import { invokeProjectQuery } from '../hook-control/projectQueryToolsCore.js';
import { isSharedGuestInput } from '../maker-host/sharedGuestTurnRegistry.js';
import { getManagedWorktreeBasePath, isRecoveredProjectReservation, recoveredProjectKey } from '../../shared/managedWorktreePaths.js';
import { readProjectSnapshot } from './projectSnapshotCore.js';
import { getForRead, captureOwnerStamp } from './worktreeStore.js';
import { pathKey } from './liveSessionRefs.js';
import { checkReservation, reservationDirectoryName } from './checkoutReservationCore.js';
import { createWorktree, restoreReservation } from './WorktreeManager.js';
import { formatWorktreeError } from './errorClassifier.js';
import type { WorktreeError, WorktreeMeta } from './types.js';

const INCOMPLETE_CHECKOUT_NOTICE = '隔离工作区未完整检出，请勿在该目录继续修改代码。';

function formatIncompleteCheckoutError(error: WorktreeError): string {
  return `${INCOMPLETE_CHECKOUT_NOTICE}${formatWorktreeError(error)}`;
}

async function prepareReservation(
  id: string, meta: WorktreeMeta, workingDir: () => string,
  assertWritable: () => void, onCheckout?: (id: string) => void,
) {
  const commit = meta.pendingCommit;
  if (!commit) throw new Error('The project is no longer reserved');
  const scope = activeOwnerScopeKey();
  const reservedPath = pathKey(meta.path);
  const guard = () => {
    assertWritable();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope ||
        captureOwnerStamp().dataOwnerId !== meta.ownerStamp?.dataOwnerId ||
        meta.sessionId !== id || !reservedPath || pathKey(workingDir()) !== reservedPath) {
      throw new Error('Project snapshot ownership changed');
    }
  };
  guard();
  await restoreReservation(meta, guard);
  const activate = async (signal: AbortSignal) => {
    guard();
    signal.throwIfAborted();
    try {
      const result = await createWorktree({
        sessionId: id, name: reservationDirectoryName(meta), sourceBranch: commit, baseRepo: meta.baseRepo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, {
        awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard, signal,
      });
      guard();
      if (!result.ok && result.error.message === WORKTREE_RESERVATION_CONFLICT_MESSAGE) {
        throw new ReservationConflictError();
      }
      if (!result.ok || pathKey(result.meta.path) !== reservedPath || result.meta.pendingCommit) {
        throw new Error(result.ok ? 'Unexpected checkout location' : formatIncompleteCheckoutError(result.error));
      }
    } catch (error) {
      await restoreReservation(meta, guard).catch(() => {
        if (error instanceof ReservationConflictError) throw new Error('The project snapshot reservation changed');
      });
      throw error;
    }
    onCheckout?.(id);
    signal.throwIfAborted();
  };
  return { guard, activate };
}

export async function checkoutRecoveredProject(
  id: string, generation: unknown,
  readBinding: () => Promise<ProjectBinding | null | undefined>,
  assertWritable: () => void,
): Promise<{ ok: boolean }> {
  return withSendToSessionLock(id, async () => {
    assertWritable();
    const row = await readBinding();
    assertWritable();
    const meta = getForRead(id);
    if (!isRecoveredProjectReservation(meta) || meta.generation !== generation ||
        !meta.ownerStamp?.dataOwnerId || isSharedGuestInput(id) || row?.status !== 'active' ||
        row.remoteHostId || row.agentDeviceId || (row.projectDir && !workingDirEquals(row.projectDir, meta.baseRepo)) ||
        !workingDirEquals(row.workingDir, meta.path) || !workingDirEquals(row.worktreePath, meta.path)) return { ok: false };
    const { activate } = await prepareReservation(id, meta, () => meta.path, assertWritable);
    await activate(new AbortController().signal);
    return { ok: true };
  });
}

export async function prepareProjectCheckout(
  id: string, opts: CreateSessionOptions, assertWritable: () => void, onCheckout?: (sessionId: string) => void,
): Promise<void> {
  if (!opts.workingDir || opts.remoteHostId || !getManagedWorktreeBasePath(path.resolve(opts.workingDir))) return;
  const meta = getForRead(id);
  if (!meta) return;
  const supportsProjectQuery = !opts.agentDeviceId && !opts.deviceHosted && !opts.botRuntimeProfile &&
    !opts.reviewMode && !opts.readOnlyTools && !opts.vendorOptions?.orcaRole &&
    ['codex', 'claude-code', 'pi'].includes(opts.agentKind);
  if (!meta.pendingCommit) {
    if (supportsProjectQuery && opts.agentKind === 'pi' && opts.resumeSessionId &&
        meta.generation && meta.recoveryKey === recoveredProjectKey(meta.generation) &&
        !meta.quarantinePath && !meta.backgroundCheckoutPending && !meta.pendingSessionTransfer &&
        meta.sessionId === id && workingDirEquals(meta.path, opts.workingDir) &&
        meta.ownerStamp?.dataOwnerId && meta.ownerStamp.dataOwnerId === captureOwnerStamp().dataOwnerId &&
        !isAppSessionBoundaryPending() && !isSharedGuestInput(id)) {
      opts.restoreWorktreeTools = true;
    }
    return;
  }
  const commit = meta.pendingCommit;
  const { guard, activate } = await prepareReservation(id, meta, () => opts.workingDir, assertWritable, onCheckout);
  if (!supportsProjectQuery) {
    await activate(new AbortController().signal);
    return;
  }
  const recoveredProject = isRecoveredProjectReservation(meta)
    ? { generation: meta.generation, ...(!isSharedGuestInput(id) ? { root: meta.baseRepo } : {}) }
    : undefined;
  if (recoveredProject) onCheckout?.(id);
  const isOwnerTurn = () => {
    guard();
    return (!recoveredProject || !!recoveredProject.root) && !isSharedGuestInput(id);
  };
  opts.readOnlyTools = true;
  opts.imProjectQuery = {
    requested: false, invoke: invokeProjectQuery,
    snapshot: {
      commit, isOwnerTurn,
      ...(recoveredProject ? { recoveredProject } : {}),
      acquireCheckoutLock: signal => acquireSendToSessionLock(id, undefined, () => 'project-checkout', signal),
      async activate(signal) {
        if (recoveredProject && !isOwnerTurn()) throw new Error('Project checkout requires the task owner');
        await activate(signal);
      },
      async document(args, current) {
        guard();
        await checkReservation(meta);
        return writeProjectDocument(meta, args, () => {
          guard();
          if (!current()) throw new Error('Project query ended');
        });
      },
      async read(operation, args) {
        guard();
        await checkReservation(meta);
        const result = await readProjectSnapshot(meta.baseRepo, commit, operation, args);
        guard();
        return result;
      },
    },
  };
}
