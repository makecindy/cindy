/**
 * Compaction is refused before the agent runs, so the copy the user gets is the
 * only explanation for why the usage ring never moved. Archived tasks stay open
 * in the chat view (2026-12-01 21:41 / 21:59), but `PRECONDITION_FAILED` is also
 * what an account swap, a remote-owned task and a missing native history return —
 * only the archived marker may tell the user to unarchive.
 */
import { describe, expect, it } from 'vitest';

import { createIpcError } from '../../../shared/ipc-errors';
import { compactFailureMessageKey } from '../compactFailureMessage';

describe('compactFailureMessageKey', () => {
  it('points a missing task at sending one message to resume it', () => {
    expect(compactFailureMessageKey(createIpcError('NOT_FOUND', 'Task no longer exists')))
      .toBe('ccAgent.sidebar.sessionMenu.compactResumeFirst');
  });

  it('names an archived task in both error shapes', () => {
    // In-process: createIpcError keeps the `[CODE]` prefix.
    expect(compactFailureMessageKey(createIpcError('PRECONDITION_FAILED', 'Task is archived or deleted')))
      .toBe('ccAgent.sidebar.sessionMenu.compactArchived');
    // Renderer side of a real IPC round trip: the prefix is already stripped.
    expect(compactFailureMessageKey(new Error(
      "Error invoking remote method 'maker:compact-session': Error: "
      + '[PRECONDITION_FAILED] Task is archived or deleted',
    ))).toBe('ccAgent.sidebar.sessionMenu.compactArchived');
  });

  it.each([
    // Same code, reasons the user cannot fix by unarchiving.
    'Restore this task on the computer that runs it first',
    'Task has no native history to restore',
    'Account changed while preparing task history',
  ])('keeps the generic copy for the other PRECONDITION_FAILED reasons: %s', (message) => {
    expect(compactFailureMessageKey(createIpcError('PRECONDITION_FAILED', message)))
      .toBe('ccAgent.sidebar.sessionMenu.compactFailed');
  });

  it('falls back to the generic copy for unknown failures', () => {
    expect(compactFailureMessageKey(createIpcError('INTERNAL', 'boom')))
      .toBe('ccAgent.sidebar.sessionMenu.compactFailed');
    expect(compactFailureMessageKey(undefined))
      .toBe('ccAgent.sidebar.sessionMenu.compactFailed');
    expect(compactFailureMessageKey(new Error('plain failure')))
      .toBe('ccAgent.sidebar.sessionMenu.compactFailed');
  });
});
