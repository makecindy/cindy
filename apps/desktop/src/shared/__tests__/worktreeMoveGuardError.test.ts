import { describe, expect, it } from 'vitest';

import { createIpcError } from '../ipc-errors';
import {
  isWorktreeMoveBlockedError,
  sessionMoveFailureFeedback,
  WORKTREE_MOVE_BLOCKED_CODE,
  WORKTREE_MOVE_BLOCKED_MESSAGE,
} from '../worktreeMoveGuardError';

describe('isWorktreeMoveBlockedError', () => {
  it('recognises the guard error in both IPC shapes', () => {
    expect(
      isWorktreeMoveBlockedError(
        createIpcError(WORKTREE_MOVE_BLOCKED_CODE, WORKTREE_MOVE_BLOCKED_MESSAGE),
      ),
    ).toBe(true);

    const overIpc = new Error(
      `Error invoking remote method 'session:update': Error: [${WORKTREE_MOVE_BLOCKED_CODE}] ${WORKTREE_MOVE_BLOCKED_MESSAGE}`,
    );
    expect(isWorktreeMoveBlockedError(overIpc)).toBe(true);

    expect(
      isWorktreeMoveBlockedError(
        new Error(`[${WORKTREE_MOVE_BLOCKED_CODE}] ${WORKTREE_MOVE_BLOCKED_MESSAGE}\n`),
      ),
    ).toBe(true);
  });

  it('ignores other failures that share the code or the wording', () => {
    expect(
      isWorktreeMoveBlockedError(createIpcError(WORKTREE_MOVE_BLOCKED_CODE, 'session is running')),
    ).toBe(false);
    expect(
      isWorktreeMoveBlockedError(createIpcError('NOT_FOUND', WORKTREE_MOVE_BLOCKED_MESSAGE)),
    ).toBe(false);
    expect(isWorktreeMoveBlockedError(new Error('plain failure'))).toBe(false);
    expect(isWorktreeMoveBlockedError(undefined)).toBe(false);
    expect(isWorktreeMoveBlockedError(null)).toBe(false);
  });
});

describe('sessionMoveFailureFeedback', () => {
  const blocked = createIpcError(WORKTREE_MOVE_BLOCKED_CODE, WORKTREE_MOVE_BLOCKED_MESSAGE);

  it('explains a rejected cross-root move instead of a generic failure', () => {
    expect(sessionMoveFailureFeedback('project', blocked)).toEqual({
      level: 'warning',
      key: 'ccAgent.sidebar.sessionMenu.moveToProjectWorktreeBlocked',
    });
    expect(sessionMoveFailureFeedback('browseProject', blocked).level).toBe('warning');
  });

  it('keeps the existing wording for other failures and for dialogue moves', () => {
    expect(sessionMoveFailureFeedback('project', new Error('boom'))).toEqual({
      level: 'error',
      key: 'ccAgent.sidebar.sessionMenu.moveToProjectFailed',
    });
    expect(sessionMoveFailureFeedback('dialogue', blocked)).toEqual({
      level: 'error',
      key: 'ccAgent.sidebar.sessionMenu.moveToDialogueFailed',
    });
  });
});
