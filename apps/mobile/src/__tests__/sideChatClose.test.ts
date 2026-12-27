import { describe, expect, it, vi } from 'vitest';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  closeMobileSideChat,
  type CloseMobileSideChatParams,
  type SideChatCloseConfirmKind,
} from '@/session/sideChatClose';
import type { RemoteSession } from '@/session/types';

vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 'child-1',
    parentSessionId: 'main-1',
    source: 'side-chat',
    userId: 'user-1',
    title: 'Main task',
    workingDir: '/repo',
    workspaceKind: 'project',
    agentKind: 'cc',
    model: 'sonnet',
    effort: 'high',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeParams(
  overrides: Partial<CloseMobileSideChatParams> = {},
): CloseMobileSideChatParams {
  const row = overrides.row ?? makeSession();
  return {
    row,
    parentId: row.parentSessionId ?? 'main-1',
    shardId: 'device-1',
    maker: {
      getSession: vi.fn(async () => row),
    },
    readLocalSession: vi.fn(() => undefined),
    invokePatchMeta: vi.fn(async () => ({ ...row, status: 'deleted' as const })),
    confirm: vi.fn(async () => true),
    isCurrent: () => true,
    cancelOutbox: vi.fn(async () => {}),
    discardPending: vi.fn(async () => {}),
    removePendingId: vi.fn(async () => {}),
    clearDraft: vi.fn(),
    applyClosedStatus: vi.fn(),
    ...overrides,
  };
}

describe('closeMobileSideChat', () => {
  it('throttles redacted close failures per stage and code while preserving the original rejection', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const log = vi.mocked(mobileDebugLog);
    log.mockClear();
    const error = { code: 'DEVICE_OFFLINE', message: 'private response' };
    const getSession = vi.fn().mockRejectedValue(error);
    const params = makeParams({ maker: { getSession }, invokePatchMeta: vi.fn().mockRejectedValue(error) });
    try {
      await expect(closeMobileSideChat(params)).rejects.toBe(error);
      await expect(closeMobileSideChat(params)).rejects.toBe(error);
      expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', 'side chat close failed',
        { stage: 'read', code: 'SYNC_DEVICE_OFFLINE' });
      getSession.mockResolvedValue(makeSession());
      await expect(closeMobileSideChat(params)).rejects.toBe(error);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenLastCalledWith('warn', 'device-link', 'side chat close failed',
        { stage: 'write', code: 'SYNC_DEVICE_OFFLINE' });
      now.mockReturnValue(61000);
      await expect(closeMobileSideChat(params)).rejects.toBe(error);
      expect(log).toHaveBeenCalledTimes(3);
      getSession.mockRejectedValue(new Error('private detail'));
      await expect(closeMobileSideChat(params)).rejects.toThrow('private detail');
      expect(log).toHaveBeenLastCalledWith('warn', 'device-link', 'side chat close failed',
        { stage: 'read', code: 'SYNC_FAILED' });
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
      expect(params.clearDraft).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('diagnoses the failed recheck without replacing the original close error', async () => {
    const log = vi.mocked(mobileDebugLog);
    log.mockClear();
    const writeError = new Error('[PRECONDITION_FAILED] updated while closing');
    const getSession = vi.fn().mockResolvedValueOnce(makeSession()).mockRejectedValueOnce({ code: 'INVOKE_TIMEOUT' });
    const params = makeParams({ maker: { getSession }, invokePatchMeta: vi.fn().mockRejectedValue(writeError) });
    await expect(closeMobileSideChat(params)).rejects.toBe(writeError);
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', 'side chat close failed',
      { stage: 'read', code: 'SYNC_INVOKE_TIMEOUT' });
  });

  it('does not report a failure for cancellation or a successful compatibility retry', async () => {
    const log = vi.mocked(mobileDebugLog);
    log.mockClear();
    await expect(closeMobileSideChat(makeParams({ confirm: async () => false }))).resolves.toBe('cancelled');
    const invokePatchMeta = vi.fn().mockRejectedValueOnce(new Error('[INVALID_PARAMS] field not allowed in patch-meta: deleteTarget'))
      .mockResolvedValueOnce(makeSession({ status: 'deleted' }));
    await expect(closeMobileSideChat(makeParams({ invokePatchMeta }))).resolves.toBe('closed');
    expect(log).not.toHaveBeenCalled();
  });

  it('deletes an unpromoted side chat with deleteTarget and cleans local state', async () => {
    const params = makeParams();
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(params.confirm).toHaveBeenCalledExactlyOnceWith('unpromoted');
    expect(params.invokePatchMeta).toHaveBeenCalledExactlyOnceWith('child-1', {
      status: 'deleted',
      deleteTarget: 'side-chat',
    });
    expect(params.removePendingId).toHaveBeenCalledExactlyOnceWith('device-1', 'main-1', 'child-1');
    expect(params.cancelOutbox).toHaveBeenCalledExactlyOnceWith('child-1', 'device-1');
    expect(params.clearDraft).toHaveBeenCalledExactlyOnceWith('child-1');
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'deleted');
  });

  it('retries plain delete only when a legacy host explicitly rejects deleteTarget', async () => {
    const invokePatchMeta = vi.fn()
      .mockRejectedValueOnce(new Error('[INVALID_PARAMS] field not allowed in patch-meta: deleteTarget'))
      .mockResolvedValueOnce(makeSession({ status: 'deleted' }));
    const params = makeParams({ invokePatchMeta });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(invokePatchMeta.mock.calls).toEqual([
      ['child-1', { status: 'deleted', deleteTarget: 'side-chat' }],
      ['child-1', { status: 'deleted' }],
    ]);
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'deleted');
  });

  it('deletes a previously archived unpromoted side chat so it leaves the follow-up list', async () => {
    const archived = makeSession({ status: 'archived' });
    const params = makeParams({ row: archived });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(params.invokePatchMeta).toHaveBeenCalledExactlyOnceWith('child-1', {
      status: 'deleted',
      deleteTarget: 'side-chat',
    });
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'deleted');
  });

  it('switches to promoted linked archive when delete hits PRECONDITION_FAILED after promotion', async () => {
    const unpromoted = makeSession();
    const promoted = makeSession({ sideChatPromoted: true, orcaRole: 'lead' });
    const getSession = vi.fn()
      .mockResolvedValueOnce(unpromoted)
      .mockResolvedValueOnce(promoted);
    const invokePatchMeta = vi.fn()
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] This follow-up is now an independent task.'))
      .mockResolvedValueOnce({ ...promoted, status: 'archived' });
    const confirm = vi.fn(async (_kind: SideChatCloseConfirmKind) => true);
    const params = makeParams({
      row: unpromoted,
      maker: { getSession },
      invokePatchMeta,
      confirm,
    });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(confirm.mock.calls).toEqual([['unpromoted'], ['promoted-running']]);
    expect(invokePatchMeta.mock.calls).toEqual([
      ['child-1', { status: 'deleted', deleteTarget: 'side-chat' }],
      ['child-1', { status: 'archived', archiveSideChatParentId: 'main-1' }],
    ]);
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'archived');
  });

  it('re-confirms if workers start on a promoted side chat before linked archive commits', async () => {
    const promotedIdle = makeSession({ sideChatPromoted: true, orcaRole: null });
    const promotedBusy = makeSession({ sideChatPromoted: true, orcaRole: 'lead' });
    const getSession = vi.fn()
      .mockResolvedValueOnce(promotedIdle)
      .mockResolvedValueOnce(promotedBusy);
    const confirm = vi.fn(async () => true);
    const params = makeParams({
      row: makeSession(),
      maker: { getSession },
      confirm,
    });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(confirm.mock.calls).toEqual([['unpromoted'], ['promoted'], ['promoted-running']]);
    expect(params.invokePatchMeta).toHaveBeenCalledExactlyOnceWith('child-1', {
      status: 'archived',
      archiveSideChatParentId: 'main-1',
    });
  });

  it('never downgrades promoted linked archive to plain archive on a legacy host', async () => {
    const promoted = makeSession({ sideChatPromoted: true, orcaRole: null });
    const invokePatchMeta = vi.fn().mockRejectedValue(
      new Error('[INVALID_PARAMS] field not allowed in patch-meta: archiveSideChatParentId'),
    );
    const params = makeParams({
      row: promoted,
      maker: { getSession: vi.fn(async () => promoted) },
      invokePatchMeta,
    });
    await expect(closeMobileSideChat(params)).rejects.toThrow('archiveSideChatParentId');
    expect(invokePatchMeta).toHaveBeenCalledExactlyOnceWith('child-1', {
      status: 'archived',
      archiveSideChatParentId: 'main-1',
    });
    expect(params.applyClosedStatus).not.toHaveBeenCalled();
    expect(params.clearDraft).not.toHaveBeenCalled();
  });

  it('discards an unconfirmed local draft offline without calling host RPCs', async () => {
    const pending = makeSession({ pendingLocalCreation: true, sideChatCreationError: 'session.sideChat.createFailed' });
    const cancelOutbox = vi.fn(async () => {});
    const params = makeParams({ row: pending, cancelOutbox });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(params.confirm).toHaveBeenCalledExactlyOnceWith('pending');
    expect(params.maker.getSession).not.toHaveBeenCalled();
    expect(params.invokePatchMeta).not.toHaveBeenCalled();
    expect(params.cancelOutbox).toHaveBeenCalledExactlyOnceWith('child-1', 'device-1');
    expect(params.discardPending).toHaveBeenCalledExactlyOnceWith(pending, 'device-1', { applyStoreRemoval: false });
    expect(params.discardPending).toHaveBeenCalledBefore(cancelOutbox);
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'deleted');
  });

  it('asks again before deleting a host child that was created during draft-discard confirmation', async () => {
    const pending = makeSession({ pendingLocalCreation: true });
    const ready = makeSession();
    let local = pending;
    const params = makeParams({
      row: pending,
      readLocalSession: () => local,
      confirm: vi.fn(async () => { local = ready; return true; }),
      maker: { getSession: vi.fn(async () => ready) },
    });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(params.confirm).toHaveBeenNthCalledWith(1, 'pending');
    expect(params.confirm).toHaveBeenNthCalledWith(2, 'unpromoted');
    expect(params.discardPending).not.toHaveBeenCalled();
    expect(params.invokePatchMeta).toHaveBeenCalledExactlyOnceWith('child-1', {
      status: 'deleted', deleteTarget: 'side-chat',
    });
  });

  it('defers store removal until a native sheet finishes dismissing when deferCommit is supplied', async () => {
    let commit: (() => void) | null = null;
    const params = makeParams({
      deferCommit: (fn) => { commit = fn; },
    });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(params.applyClosedStatus).not.toHaveBeenCalled();
    expect(commit).not.toBeNull();
    commit!();
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'deleted');
  });

  it('stops cleanly when confirmation is cancelled or auth owner changes', async () => {
    const cancelled = makeParams({ confirm: vi.fn(async () => false) });
    await expect(closeMobileSideChat(cancelled)).resolves.toBe('cancelled');
    expect(cancelled.maker.getSession).not.toHaveBeenCalled();
    expect(cancelled.invokePatchMeta).not.toHaveBeenCalled();
    expect(cancelled.applyClosedStatus).not.toHaveBeenCalled();

    let current = true;
    const stale = makeParams({
      isCurrent: () => current,
      confirm: vi.fn(async () => { current = false; return true; }),
    });
    await expect(closeMobileSideChat(stale)).resolves.toBe('cancelled');
    expect(stale.invokePatchMeta).not.toHaveBeenCalled();
    expect(stale.applyClosedStatus).not.toHaveBeenCalled();
  });

  it('treats an already-missing host row as closed and cleans local state', async () => {
    const params = makeParams({
      maker: { getSession: vi.fn().mockRejectedValue(new Error('[NOT_FOUND] Session 不存在')) },
    });
    await expect(closeMobileSideChat(params)).resolves.toBe('closed');
    expect(params.invokePatchMeta).not.toHaveBeenCalled();
    expect(params.applyClosedStatus).toHaveBeenCalledExactlyOnceWith('device-1', 'child-1', 'deleted');
  });
});
