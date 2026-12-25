import { ReservationConflictError, WORKTREE_RESERVATION_CONFLICT_MESSAGE } from '@cindy/maker-shared/worktree-paths';
import { writeProjectDocument } from './projectDocumentCore.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { invokeProjectQuery } from '../hook-control/projectQueryToolsCore.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { isSafeProjectSubdir, relativeProjectSubdir, worktreeSubdirPath } from './projectSubdir.js';
import { readProjectSnapshot } from './projectSnapshotCore.js';
import { displaySourceBranchName } from './sourceRef.js';
import { getForRead, captureOwnerStamp } from './worktreeStore.js';
import { checkReservation } from './checkoutReservationCore.js';
import { createWorktree, restoreReservation } from './WorktreeManager.js';
import { sanitizeWorktreeErrorSummary } from './errorClassifier.js';
import type { WorktreeError } from './types.js';

const INCOMPLETE_CHECKOUT_NOTICE = '隔离工作区未完整检出，请勿在该目录继续修改代码。';

function formatIncompleteCheckoutError(error: WorktreeError): string {
  const message = sanitizeWorktreeErrorSummary(error.message ?? '') || '操作失败';
  const detail = error.rawStderr ? sanitizeWorktreeErrorSummary(error.rawStderr) : '';
  const hint = error.hint ? sanitizeWorktreeErrorSummary(error.hint) : '';
  const headline = detail && detail !== message ? `${message}（${detail}）` : message;
  return `${INCOMPLETE_CHECKOUT_NOTICE}${hint && hint !== detail ? `${headline}；${hint}` : headline}`;
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

type ProjectSnapshot = NonNullable<NonNullable<CreateSessionOptions['imProjectQuery']>['snapshot']>;

function recordedProjectSubdir(value: string | undefined): string | undefined {
  return value && isSafeProjectSubdir(value) ? value : undefined;
}

export async function prepareProjectCheckout(
  id: string, opts: CreateSessionOptions, assertWritable: () => void,
  onCheckout?: (sessionId: string, workingDir?: string) => void | Promise<void>,
): Promise<void> {
  if (!opts.workingDir || opts.remoteHostId || !getManagedWorktreeBasePath(path.resolve(opts.workingDir))) return;
  const meta = getForRead(id);
  if (!meta) return;
  if (!meta.pendingCommit) {
    const subdir = recordedProjectSubdir(meta.projectSubdir);
    if (!subdir) return;
    const relative = path.relative(path.resolve(meta.path), path.resolve(opts.workingDir));
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
    const checkoutDir = worktreeSubdirPath(meta.path, subdir);
    if (await isDirectory(checkoutDir)) opts.workingDir = checkoutDir;
    return;
  }
  const commit = meta.pendingCommit;
  const projectSubdir = recordedProjectSubdir(meta.projectSubdir)
    ?? await relativeProjectSubdir(meta.baseRepo, opts.projectDir);
  const scope = activeOwnerScopeKey();
  const guard = () => {
    assertWritable();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope ||
        captureOwnerStamp().dataOwnerId !== meta.ownerStamp?.dataOwnerId ||
        meta.sessionId !== id || path.resolve(opts.workingDir) !== path.resolve(meta.path)) {
      throw new Error('Project snapshot ownership changed');
    }
  };
  guard();
  await restoreReservation(meta, guard);
  const snapshot: ProjectSnapshot = {
    commit,
    baseBranch: displaySourceBranchName(meta.sourceBranch),
    ...(projectSubdir ? {
      subdir: projectSubdir,
      checkoutWorkingDir: worktreeSubdirPath(meta.path, projectSubdir),
    } : {}),
    isOwnerTurn() {
      guard();
      return !isSharedGuestTurnActive(id);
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
      const result = await readProjectSnapshot(meta.baseRepo, commit, operation, args, projectSubdir);
      guard();
      return result;
    },
    async activate(signal) {
      guard();
      signal.throwIfAborted();
      try {
        const result = await createWorktree({
          sessionId: id, name: meta.name, sourceBranch: commit, baseRepo: meta.baseRepo,
          recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
          ...(opts.projectDir ? { projectDir: opts.projectDir } : {}),
        }, {
          awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard, signal,
        });
        guard();
        if (!result.ok && result.error.message === WORKTREE_RESERVATION_CONFLICT_MESSAGE) {
          throw new ReservationConflictError();
        }
        if (!result.ok || result.meta.path !== meta.path || result.meta.pendingCommit) {
          throw new Error(result.ok ? 'Unexpected checkout location' : formatIncompleteCheckoutError(result.error));
        }
      } catch (error) {
        await restoreReservation(meta, guard).catch(() => {
          if (error instanceof ReservationConflictError) throw new Error('The project snapshot reservation changed');
        });
        throw error;
      }
      if (snapshot.checkoutWorkingDir && !(await isDirectory(snapshot.checkoutWorkingDir))) {
        delete snapshot.checkoutWorkingDir;
      }
      if (snapshot.checkoutWorkingDir) await onCheckout?.(id, snapshot.checkoutWorkingDir);
      else await onCheckout?.(id);
      signal.throwIfAborted();
    },
  };
  if (opts.agentDeviceId || opts.deviceHosted || opts.botRuntimeProfile || opts.reviewMode || opts.readOnlyTools ||
      opts.vendorOptions?.orcaRole || !['codex', 'claude-code', 'pi'].includes(opts.agentKind)) {
    await snapshot.activate(new AbortController().signal);
    if (snapshot.checkoutWorkingDir) opts.workingDir = snapshot.checkoutWorkingDir;
    return;
  }
  opts.readOnlyTools = true;
  opts.imProjectQuery = {
    requested: false, invoke: invokeProjectQuery,
    snapshot,
  };
}
