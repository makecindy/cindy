import type { DiscardPrecreatedWorktreeResult } from '../worktree/WorktreeManager.js';
import { formatPrecreatedWorktreePreservedMessage } from '../../shared/remotePrecreatedWorktreeLedger.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { isIpcError } from '../../shared/ipc-errors.js';

export const WORKTREE_DISCARD_PRECREATED_CHANNEL = 'worktree:discard-precreated';
export const WORKTREE_CANCEL_PRECREATED_CHANNEL = 'worktree:cancel-precreated';

const MAX_SESSION_ID_LENGTH = 256;
const MAX_EXPECTED_PATH_LENGTH = 4_096;
const MAX_RECOVERY_KEY_LENGTH = 256;

export interface PrecreatedWorktreeDiscardHandlerDeps {
  assertCaller(event: unknown): void;
  captureWriteScope?(event: unknown): { assertWriteAllowed: () => void; ownerId: string };
  withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  isSessionClaimed(sessionId: string, event?: unknown): Promise<boolean>;
  discard(
    sessionId: string,
    expectedPath: string,
    options: { canRemove: () => Promise<boolean>; reclaimOrphanedRuntimeLeases?: boolean },
  ): Promise<DiscardPrecreatedWorktreeResult>;
  discardByRecoveryKey(
    sessionId: string,
    recoveryKey: string,
    options: { canRemove: () => Promise<boolean>; reclaimOrphanedRuntimeLeases?: boolean },
  ): Promise<DiscardPrecreatedWorktreeResult>;
  cancel?: (
    sessionId: string,
    locator: { path?: string; recoveryKey?: string },
    options: { canRemove: () => Promise<boolean>; reclaimOrphanedRuntimeLeases?: boolean },
  ) => Promise<DiscardPrecreatedWorktreeResult>;
  reclaimFailedCreate?: (
    sessionId: string,
    locator: { path?: string; recoveryKey?: string },
    options: { assertWriteAllowed: () => void; ownerId: string },
  ) => Promise<DiscardPrecreatedWorktreeResult | null>;
}

async function readSessionClaimed(
  deps: PrecreatedWorktreeDiscardHandlerDeps,
  sessionId: string,
  event: unknown,
): Promise<boolean> {
  try {
    return await deps.isSessionClaimed(sessionId, event);
  } catch (error) {
    if (isIpcError(error)) throw error;
    throwIpcError('INTERNAL', '无法确认预创建 worktree 的会话归属');
  }
}

function isPrecreatedLockBusyError(err: unknown): boolean {
  return (
    err instanceof Error
    && err.message.includes('Worktree creation or cancellation is still in progress')
  );
}

export function registerPrecreatedWorktreeDiscardHandler(
  registry: IpcHandlerRegistry,
  deps: PrecreatedWorktreeDiscardHandlerDeps,
): void {
  const register = (channel: string, cancel: boolean) => registry.handle(channel, async (event, raw: unknown) => {
    deps.assertCaller(event);
    const scope = deps.captureWriteScope?.(event);
    const body = requireObject(raw, 'discard pre-created worktree request');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const hasPath = body.path !== undefined;
    const hasRecoveryKey = body.recoveryKey !== undefined;
    if (hasPath === hasRecoveryKey) {
      throwIpcError(
        'INVALID_PARAMS',
        'discard pre-created worktree requires exactly one recovery locator',
      );
    }
    const expectedPath = hasPath ? requireString(body.path, 'path') : null;
    const recoveryKey = hasRecoveryKey
      ? requireString(body.recoveryKey, 'recoveryKey')
      : null;
    if (
      sessionId.length > MAX_SESSION_ID_LENGTH ||
      (expectedPath !== null && expectedPath.length > MAX_EXPECTED_PATH_LENGTH) ||
      (recoveryKey !== null && recoveryKey.length > MAX_RECOVERY_KEY_LENGTH)
    ) {
      throwIpcError('INVALID_PARAMS', 'discard pre-created worktree request is too large');
    }

    const reclaimFailedCreate = async () => {
      if (!scope || !deps.reclaimFailedCreate) return null;
      try {
        return await deps.reclaimFailedCreate(sessionId,
          expectedPath !== null ? { path: expectedPath } : { recoveryKey: recoveryKey! }, scope);
      } catch (err) {
        if (isIpcError(err) || isPrecreatedLockBusyError(err)) throw err;
        throwIpcError('INTERNAL', '预创建 worktree 回收失败');
      }
    };

    try {
      return await deps.withSessionLock(sessionId, async () => {
        scope?.assertWriteAllowed();
        if (await readSessionClaimed(deps, sessionId, event)) {
          const reclaimed = await reclaimFailedCreate();
          if (reclaimed?.status === 'discarded') return { discarded: true, branchDeleted: reclaimed.branchDeleted };
          throwIpcError('PRECONDITION_FAILED', formatPrecreatedWorktreePreservedMessage('claimed'));
        }

        let result: DiscardPrecreatedWorktreeResult;
        try {
          const options = {
            canRemove: async () => {
              scope?.assertWriteAllowed();
              const claimed = await readSessionClaimed(deps, sessionId, event);
              scope?.assertWriteAllowed();
              return !claimed;
            },
            reclaimOrphanedRuntimeLeases: true,
            ...scope,
          };
          if (cancel) {
            if (!deps.cancel) throw new Error('Cancellation unavailable');
            result = await deps.cancel(sessionId,
              expectedPath !== null ? { path: expectedPath } : { recoveryKey: recoveryKey! }, options);
          } else if (expectedPath !== null) {
            result = await deps.discard(sessionId, expectedPath, options);
          } else if (recoveryKey !== null) {
            result = await deps.discardByRecoveryKey(sessionId, recoveryKey, options);
          } else {
            throwIpcError('INVALID_PARAMS', 'discard pre-created worktree locator is missing');
          }
        } catch (err) {
          if (isIpcError(err)) throw err;
          if (isPrecreatedLockBusyError(err)) {
            throwIpcError('PRECONDITION_FAILED', formatPrecreatedWorktreePreservedMessage('in-progress'));
          }
          throwIpcError('INTERNAL', '预创建 worktree 回收失败');
        }

        if (result.status === 'path-mismatch') {
          throwIpcError('PERMISSION_DENIED', '预创建 worktree 路径与登记记录不匹配');
        }
        if (result.status === 'preserved') {
          if (await readSessionClaimed(deps, sessionId, event)) {
            throwIpcError('PRECONDITION_FAILED', formatPrecreatedWorktreePreservedMessage('claimed'));
          }
          throwIpcError('PRECONDITION_FAILED', formatPrecreatedWorktreePreservedMessage(result.reason));
        }
        return {
          discarded: true,
          ...(result.status === 'discarded' ? { branchDeleted: result.branchDeleted } : {}),
        };
      });
    } catch (err) {
      if (isPrecreatedLockBusyError(err)) {
        throwIpcError('PRECONDITION_FAILED', formatPrecreatedWorktreePreservedMessage('in-progress'));
      }
      throw err;
    }
  });
  register(WORKTREE_DISCARD_PRECREATED_CHANNEL, false);
  if (deps.cancel) register(WORKTREE_CANCEL_PRECREATED_CHANNEL, true);
}
