import { extractIpcError } from './ipcError';

export const WORKTREE_MOVE_BLOCKED_CODE = 'PRECONDITION_FAILED';

export const WORKTREE_MOVE_BLOCKED_MESSAGE =
  'A worktree session cannot be moved outside its worktree; worktree handoff is required';

function stripCodePrefix(message: string): string {
  return message.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();
}

export function isWorktreeMoveBlockedError(err: unknown): boolean {
  const ipcError = extractIpcError(err);
  return (
    ipcError?.code === WORKTREE_MOVE_BLOCKED_CODE &&
    stripCodePrefix(ipcError.message) === WORKTREE_MOVE_BLOCKED_MESSAGE
  );
}

export interface SessionMoveFailureFeedback {
  level: 'warning' | 'error';
  key: string;
}

export function sessionMoveFailureFeedback(
  moveKind: string,
  err: unknown,
): SessionMoveFailureFeedback {
  if (moveKind !== 'dialogue' && isWorktreeMoveBlockedError(err)) {
    return {
      level: 'warning',
      key: 'ccAgent.sidebar.sessionMenu.moveToProjectWorktreeBlocked',
    };
  }
  return {
    level: 'error',
    key:
      moveKind === 'dialogue'
        ? 'ccAgent.sidebar.sessionMenu.moveToDialogueFailed'
        : 'ccAgent.sidebar.sessionMenu.moveToProjectFailed',
  };
}
