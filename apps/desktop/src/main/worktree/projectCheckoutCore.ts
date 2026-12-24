import { ReservationConflictError, WORKTREE_RESERVATION_CONFLICT_MESSAGE } from '@cindy/maker-shared/worktree-paths';
import { projectPluginResultRoot, writeProjectDocument } from './projectDocumentCore.js';
import path from 'node:path';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { invokeProjectQuery } from '../hook-control/projectQueryToolsCore.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { readPluginResult, readProjectSnapshot } from './projectSnapshotCore.js';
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

export async function prepareProjectCheckout(
  id: string, opts: CreateSessionOptions, assertWritable: () => void, onCheckout?: (sessionId: string) => void,
): Promise<void> {
  if (!opts.workingDir || opts.remoteHostId || !getManagedWorktreeBasePath(path.resolve(opts.workingDir))) return;
  const meta = getForRead(id);
  if (!meta?.pendingCommit) return;
  const commit = meta.pendingCommit;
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
  const activate = async (signal: AbortSignal) => {
    guard();
    signal.throwIfAborted();
    try {
      const result = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: commit, baseRepo: meta.baseRepo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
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
    onCheckout?.(id);
    signal.throwIfAborted();
  };
  if (opts.agentDeviceId || opts.deviceHosted || opts.botRuntimeProfile || opts.reviewMode || opts.readOnlyTools ||
      opts.vendorOptions?.orcaRole || !['codex', 'claude-code', 'pi'].includes(opts.agentKind)) {
    await activate(new AbortController().signal);
    return;
  }
  const guardPluginResults = () => {
    guard();
    if (isSharedGuestTurnActive(id)) throw new Error('Plugin results require the task owner');
  };
  const pluginResultRoot = async () => {
    guardPluginResults();
    await checkReservation(meta);
    const current = getForRead(id);
    if (!current || current.generation !== meta.generation || current.pendingCommit !== commit ||
        current.path !== meta.path || current.ownerStamp?.dataOwnerId !== meta.ownerStamp?.dataOwnerId) {
      throw new Error('Project snapshot changed');
    }
    return projectPluginResultRoot(meta, guardPluginResults);
  };
  opts.readOnlyTools = true;
  opts.imProjectQuery = {
    requested: false, invoke: invokeProjectQuery,
    snapshot: {
      commit, activate, pluginResultRoot,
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
        if (operation === 'snapshot_read' && args.source === 'plugin') {
          const result = await readPluginResult(await pluginResultRoot(), args);
          guardPluginResults();
          return result;
        }
        guard();
        await checkReservation(meta);
        const result = await readProjectSnapshot(meta.baseRepo, commit, operation, args);
        guard();
        return result;
      },
    },
  };
}
