// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopRemoteOutboxRecord } from '../../main/maker-host/remoteOutboxStoreCore';
import {
  clearDesktopRemoteOutboxRuntimeState,
  completePendingRemoteCreation,
  failPendingRemoteCreation,
  getPendingRemoteCreation,
  hasPendingRemoteCreation,
  hasPersistedRemoteOutboxMessage,
  hasPersistedRemoteOutboxSession,
  hydrateDesktopRemoteOutbox,
  notifyRemoteOutboxReconnect,
  persistRemoteOutboxMessage,
  persistRemoteDispatchState,
  recordPendingRemoteCreation,
  registerDesktopRemoteOutboxHandlers,
  removeRemoteOutboxMessage,
  removeRemoteOutboxSession,
  resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import {
  createRemoteSessionForPreview,
  previewRemoteCreation,
  resumePersistedRemoteCreation,
  updateRemoteCreationAttachments,
  updateRemoteCreationPrecreatedWorktree,
} from '@/features/cc-agent/remoteSessionHandoff';
import {
  getDraft as getComposerDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import { composerDocumentToPlainText } from '@/lib/composerListDocument';
import {
  getDraft as getNewMakerDraft,
  resolveProjectWorktreeEnabled,
} from '@/state/newMakerDraft';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { DeviceLinkCreateArgs } from '@/features/cc-agent/deviceLinkCreateArgs';
import { makerChatStore } from '@/lib/makerChatStore';
import { dispatchRecoveredRemoteCreationFirstMessage } from '@/state/useComposerDraftHost';

describe('desktopRemoteOutbox and offline remote creation', () => {
  let storedRecords: DesktopRemoteOutboxRecord[] = [];
  let upsertMock: ReturnType<typeof vi.fn>;
  let removeMock: ReturnType<typeof vi.fn>;
  let removeSessionMock: ReturnType<typeof vi.fn>;
  let listMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    storedRecords = [];
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-1');
    upsertMock = vi.fn(async (record: DesktopRemoteOutboxRecord) => {
      storedRecords = storedRecords.filter(
        (item) => !(item.kind === record.kind && item.sessionId === record.sessionId && item.clientId === record.clientId),
      );
      storedRecords.push(record);
      return record;
    });
    removeMock = vi.fn(async (params: { sessionId: string; clientId: string; kind?: string }) => {
      const before = storedRecords.length;
      storedRecords = storedRecords.filter(
        (item) =>
          !(
            item.sessionId === params.sessionId &&
            item.clientId === params.clientId &&
            (!params.kind || item.kind === params.kind)
          ),
      );
      return storedRecords.length !== before;
    });
    removeSessionMock = vi.fn(async (sessionId: string) => {
      const before = storedRecords.length;
      storedRecords = storedRecords.filter((item) => item.sessionId !== sessionId);
      return before - storedRecords.length;
    });
    listMock = vi.fn(async () => [...storedRecords]);

    Object.assign(window, {
      electronAPI: {
        remoteOutbox: {
          list: listMock,
          upsert: upsertMock,
          remove: removeMock,
          removeSession: removeSessionMock,
        },
      },
    });
  });

  afterEach(() => {
    resetDesktopRemoteOutboxForTest();
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('does not publish a remote creation preview when its outbox write fails', async () => {
    upsertMock.mockRejectedValueOnce(new Error('EACCES'));
    const id = 'creation-save-failed';
    await expect(Promise.resolve().then(() => previewRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', remoteSessionId: id,
      createArgs: { id, agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      nowIso: '2026-12-14T00:00:00.000Z', logTag: 'test',
    }, 'Keep draft', { clientId: 'creation-save-failed-input', role: 'user', content: 'Keep draft' }))).rejects.toThrow();
    expect(hasPendingRemoteCreation(id)).toBe(false);
    expect(remoteProjectsStore.getCreationPreview(id)).toBeUndefined();
    expect(storedRecords).toEqual([]);
  });

  it('does not publish a late creation write into another account', async () => {
    let finishWrite!: () => void;
    upsertMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
    const id = 'creation-owner-changed';
    const preview = previewRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', remoteSessionId: id,
      createArgs: { id, agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      nowIso: '2026-12-14T00:00:00.000Z', logTag: 'test',
    }, 'Private draft', { clientId: 'creation-owner-input', role: 'user', content: 'Private draft' });
    setDataOwnerGeneration('owner-2');
    finishWrite();
    await expect(preview).rejects.toThrow('owner changed');
    expect(hasPendingRemoteCreation(id)).toBe(false);
    expect(remoteProjectsStore.getCreationPreview(id)).toBeUndefined();
  });

  it('restores an already durable creation when new outbox writes fail', async () => {
    const id = 'creation-restart-disk-full';
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId: id, clientId: 'saved-first-input',
      title: 'Saved task', createArgs: { id, agentKind: 'codex', workingDir: '/repo', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      firstMessage: { clientId: 'saved-first-input', content: 'Already saved', createdAt: '2026-12-14T00:00:00.000Z' },
    });
    resetDesktopRemoteOutboxForTest();
    upsertMock.mockClear();
    upsertMock.mockRejectedValue(new Error('ENOSPC'));
    let finishCreate!: (result: { sessionId: string; workDir: string }) => void;
    const invoke = vi.fn(() => new Promise<{ sessionId: string; workDir: string }>((resolve) => { finishCreate = resolve; }));
    Object.assign(window.electronAPI!, { deviceLink: { invoke } });
    let resumed: Promise<void> | undefined;
    registerDesktopRemoteOutboxHandlers({ onRehydrateCreation: (record) => {
      resumed = resumePersistedRemoteCreation(record, async () => true);
    } });
    await hydrateDesktopRemoteOutbox('owner-1');
    expect(resumed).toBeDefined();
    expect(invoke).toHaveBeenCalled();
    expect(remoteProjectsStore.getCreationPreview(id)?.message.content).toBe('Already saved');
    expect(hasPendingRemoteCreation(id)).toBe(true);
    expect(storedRecords).toHaveLength(1);
    expect(upsertMock).not.toHaveBeenCalled();
    finishCreate({ sessionId: id, workDir: '/repo' });
    await expect(resumed).resolves.toBeUndefined();
  });

  it('does not let an account switch after preview dispatch an old creation', async () => {
    const id = 'creation-resume-owner-boundary';
    const record = await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId: id, clientId: 'owner-first-input',
      title: 'Private task', createArgs: { id, agentKind: 'codex', workingDir: '/repo', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      firstMessage: { clientId: 'owner-first-input', content: 'Private input', createdAt: '2026-12-14T00:00:00.000Z' },
    });
    const invoke = vi.fn(async () => ({ sessionId: id, workDir: '/repo' }));
    Object.assign(window.electronAPI!, { deviceLink: { invoke } });
    const unsubscribe = remoteProjectsStore.subscribe(() => {
      if (remoteProjectsStore.getCreationPreview(id)) {
        queueMicrotask(() => {
          setDataOwnerGeneration('owner-2');
          clearDesktopRemoteOutboxRuntimeState();
        });
      }
    });
    try {
      await resumePersistedRemoteCreation(record, async () => true);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it.each(['retry', 'cancel', 'account-switch'] as const)('retains the durable creation after a production send write failure until %s', async (action) => {
    const id = `recovered-first-message-write-failure-${action}`;
    const saved = await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId: id, clientId: 'durable-first-input',
      title: 'Saved task', createArgs: { id, agentKind: 'codex', workingDir: '/repo', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      firstMessage: { clientId: 'durable-first-input', content: 'Keep until transferred', createdAt: '2026-12-14T00:00:00.000Z' },
    });
    const write = upsertMock.getMockImplementation()!;
    upsertMock.mockClear();
    upsertMock.mockRejectedValue(new Error('ENOSPC'));
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:create-session') return { sessionId: id, workDir: '/repo' };
      throw new Error('[NOT_CONNECTED] offline');
    });
    Object.assign(window.electronAPI!, { deviceLink: { invoke } });
    let finished = false;
    const resumed = resumePersistedRemoteCreation(saved, dispatchRecoveredRemoteCreationFirstMessage).then(() => { finished = true; });
    try {
      await vi.waitFor(() => expect(upsertMock).toHaveBeenCalled());
      await vi.waitFor(() => expect(makerChatStore.getSnapshot(id).messages).toEqual([]));
      await Promise.resolve();
      expect(hasPendingRemoteCreation(id)).toBe(true);
      expect(storedRecords.some((r) => r.kind === 'creation' && r.sessionId === id)).toBe(true);
      expect(finished).toBe(false);
      if (action !== 'retry') {
        const writesBeforeCancel = upsertMock.mock.calls.length;
        if (action === 'cancel') completePendingRemoteCreation(id);
        else {
          setDataOwnerGeneration('owner-2');
          clearDesktopRemoteOutboxRuntimeState();
        }
        notifyRemoteOutboxReconnect('mac-mini');
        await resumed;
        expect(upsertMock).toHaveBeenCalledTimes(writesBeforeCancel);
        expect(storedRecords.some((r) => r.kind === 'message' && r.sessionId === id)).toBe(false);
        if (action === 'account-switch') expect(storedRecords.some((r) => r.kind === 'creation' && r.sessionId === id)).toBe(true);
        return;
      }
      upsertMock.mockImplementation(write);
      notifyRemoteOutboxReconnect('mac-mini');
      await resumed;
      expect(storedRecords.some((r) => r.kind === 'message' && r.clientId === saved.clientId)).toBe(true);
      expect(hasPendingRemoteCreation(id)).toBe(false);
      expect(invoke.mock.calls.filter((call) => call[1] === 'maker:create-session')).toHaveLength(1);
    } finally {
      clearDesktopRemoteOutboxRuntimeState();
      await resumed;
    }
  });

  it('keeps remote creation queued on transient offline error and succeeds on reconnect', async () => {
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-offline-1',
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/Users/mini/project',
      model: 'claude-sonnet-4-5',
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
    };
    await previewRemoteCreation(
      {
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        remoteSessionId: 'sess-offline-1',
        workDir: '/Users/mini/project',
        createArgs,
        nowIso: '2026-12-09T00:00:00.000Z',
        logTag: 'test',
      },
      'Offline task',
      {
        clientId: 'client-1',
        role: 'user',
        content: 'first message while offline',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    );

    expect(hasPendingRemoteCreation('sess-offline-1')).toBe(true);
    expect(upsertMock).toHaveBeenCalledTimes(1);

    let attempt = 0;
    let resolveFirstFailed!: () => void;
    const firstFailed = new Promise<void>((resolve) => {
      resolveFirstFailed = resolve;
    });
    const invoke = vi.fn(async (channel: string) => {
      attempt += 1;
      if (attempt === 1) {
        queueMicrotask(() => resolveFirstFailed());
        throw new Error('[NOT_CONNECTED] target computer offline');
      }
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] not created yet');
      }
      return { sessionId: 'sess-offline-1', workDir: '/Users/mini/project' };
    });

    const creationPromise = createRemoteSessionForPreview(createArgs, 'sess-offline-1', invoke);
    await firstFailed;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(getPendingRemoteCreation('sess-offline-1')?.hostCreateStarted).toBe(true);

    notifyRemoteOutboxReconnect('mac-mini');
    const created = await creationPromise;
    expect(created).toEqual({ sessionId: 'sess-offline-1', workDir: '/Users/mini/project' });

    const onCompleted = vi.fn();
    registerDesktopRemoteOutboxHandlers({ onCreationCompleted: onCompleted });
    remoteProjectsStore.clearCreationPreview('sess-offline-1');
    expect(hasPendingRemoteCreation('sess-offline-1')).toBe(false);
    expect(onCompleted).toHaveBeenCalledWith('sess-offline-1');
  });

  it('fails immediately on deterministic creation error without retrying', async () => {
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-bad-1',
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/nonexistent',
      model: 'claude-sonnet-4-5',
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
    };
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-bad-1',
      clientId: 'client-bad-1',
      title: 'Bad task',
      createArgs: { ...createArgs },
      firstMessage: {
        clientId: 'client-bad-1',
        content: 'hello',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    });

    const invoke = vi.fn(async () => {
      throw new Error('[INVALID_ARGS] workingDir does not exist');
    });

    await expect(
      createRemoteSessionForPreview(createArgs, 'sess-bad-1', invoke),
    ).rejects.toThrow('[INVALID_ARGS]');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('hydrates persisted creations before follow-up messages in strict localSeq order on restart', async () => {
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-restart-1',
      clientId: 'msg-1',
      title: 'Restart test',
      createArgs: { id: 'sess-restart-1', agentKind: 'cc', workingDir: '/repo' },
      firstMessage: {
        clientId: 'msg-1',
        content: 'first',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    });
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-restart-1',
      clientId: 'msg-2',
      deliveryMode: 'queue',
      queued: {
        clientId: 'msg-2',
        content: 'second',
        createdAt: '2026-12-09T00:00:01.000Z',
      },
    });
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-restart-1',
      clientId: 'msg-3',
      deliveryMode: 'queue',
      queued: {
        clientId: 'msg-3',
        content: 'third',
        createdAt: '2026-12-09T00:00:02.000Z',
      },
    });
    await Promise.resolve();

    resetDesktopRemoteOutboxForTest();
    const order: string[] = [];
    registerDesktopRemoteOutboxHandlers({
      onRehydrateCreation: (rec) => {
        order.push(`creation:${rec.clientId}`);
      },
      onRehydrateMessage: (rec) => {
        order.push(`message:${rec.clientId}`);
      },
    });

    await hydrateDesktopRemoteOutbox('owner-1');
    expect(order).toEqual(['creation:msg-1', 'message:msg-2', 'message:msg-3']);
    expect(hasPendingRemoteCreation('sess-restart-1')).toBe(true);

    completePendingRemoteCreation('sess-restart-1');
    expect(hasPendingRemoteCreation('sess-restart-1')).toBe(false);
  });

  it.each([false, true])('restores the first send ahead of follow-ups after creation is removed (reloaded: %s)', async (reload) => {
    const deviceId = 'mac-mini';
    const sessionId = 'sess-first-order';
    const createdAt = '2026-12-09T00:00:00.000Z';
    const firstMessage = { clientId: 'first', content: 'first', createdAt };
    const creation = await recordPendingRemoteCreation({
      deviceId, deviceName: 'Mac mini', sessionId, clientId: firstMessage.clientId, title: 'Restart test',
      createArgs: { id: sessionId, agentKind: 'codex', workingDir: '/repo' },
      firstMessage,
    });
    const persist = (clientId: string) => persistRemoteOutboxMessage({
      deviceId, sessionId, clientId, deliveryMode: 'queue', queued: { clientId, content: clientId, createdAt },
    });
    expect(await persist('second')).toBe(true);
    if (reload) {
      resetDesktopRemoteOutboxForTest();
      await hydrateDesktopRemoteOutbox('owner-1');
    }
    expect(await persist('third')).toBe(true);
    expect(await persist('first')).toBe(true);
    completePendingRemoteCreation(sessionId);
    expect(storedRecords.map(row => row.kind)).toEqual(['message', 'message', 'message']);

    resetDesktopRemoteOutboxForTest();
    const restored: string[] = [];
    registerDesktopRemoteOutboxHandlers({ onRehydrateMessage: row => restored.push(row.clientId) });
    await hydrateDesktopRemoteOutbox('owner-1');
    expect(restored).toEqual(['first', 'second', 'third']);
    expect(storedRecords.find(row => row.clientId === 'first')?.localSeq).toBe(creation.localSeq);
  });

  it('does not reuse a pending creation sequence for a message on a different device', async () => {
    const sessionId = 'sess-other-device';
    const firstMessage = { clientId: 'first', content: 'first', createdAt: '2026-12-09T00:00:00.000Z' };
    const creation = await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId, clientId: firstMessage.clientId, title: 'Restart test',
      createArgs: { id: sessionId, agentKind: 'codex', workingDir: '/repo' },
      firstMessage,
    });
    expect(await persistRemoteOutboxMessage({
      deviceId: 'other', sessionId, clientId: firstMessage.clientId, deliveryMode: 'queue', queued: firstMessage,
    })).toBe(true);
    expect(storedRecords.find(row => row.kind === 'message')?.localSeq).toBeGreaterThan(creation.localSeq);
  });

  it('retains recoverable creation preview with editAfterFailure when resumed creation fails deterministically', async () => {
    setComposerDraftOwner('owner-1');
    const invoke = vi.fn(async () => {
      throw new Error('[INVALID_ARGS] working directory deleted');
    });
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      deviceLink: { invoke },
    });

    const onNavigate = vi.fn();
    await resumePersistedRemoteCreation(
      {
        kind: 'creation',
        id: 'creation:sess-recover-1:client-rec-1',
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        sessionId: 'sess-recover-1',
        clientId: 'client-rec-1',
        createdAt: 1000,
        updatedAt: 1000,
        localSeq: 1,
        state: 'queued',
        title: 'Deleted dir task',
        createArgs: {
          id: 'sess-recover-1',
          agentKind: 'claude-code',
          workspaceKind: 'project',
          workingDir: '/deleted/project',
          model: 'claude-sonnet-4-5',
          effort: 'high',
          permissionMode: 'default',
          fastMode: false,
        },
        firstMessage: {
          clientId: 'client-rec-1',
          content: 'do not lose this first message',
          createdAt: '2026-12-09T00:00:00.000Z',
          workingDir: '/deleted/project',
          attachments: [
            {
              id: 'att-rec-1',
              name: 'diagram.png',
              path: '/tmp/diagram.png',
              ext: '.png',
              size: 1024,
              category: 'image',
              mimeType: 'image/png',
              url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
            },
          ],
        },
      },
      async () => true,
      { onEditAfterFailureNavigate: onNavigate },
    );

    const preview = remoteProjectsStore.getCreationPreview('sess-recover-1');
    expect(preview).toBeDefined();
    expect(typeof preview?.editAfterFailure).toBe('function');

    preview!.editAfterFailure!();

    const recovered = getComposerDraft('remote-create-draft-sess-recover-1');
    expect(composerDocumentToPlainText(recovered?.text ?? null).trim()).toBe(
      'do not lose this first message',
    );
    expect(recovered?.attachments).toHaveLength(1);
    expect(recovered?.attachments[0]?.id).toBe('att-rec-1');
    expect(remoteProjectsStore.getCreationPreview('sess-recover-1')).toBeUndefined();
    expect(hasPendingRemoteCreation('sess-recover-1')).toBe(false);
    expect(onNavigate).toHaveBeenCalledWith('sess-recover-1');
  });

  async function saveFailedPreview(id: string, onAttempt?: () => void) {
    const clientId = `${id}-first`;
    const saved = await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId: id, clientId, title: 'Missing directory',
      createArgs: { id, agentKind: 'codex', workingDir: '/missing', workspaceKind: 'project', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      firstMessage: {
        clientId, content: 'keep my first message', createdAt: '2026-12-15T05:06:18.000Z',
        attachments: [{
          id: 'kept-file', name: 'diagram.png', path: '/tmp/diagram.png', ext: '.png',
          size: 1024, category: 'image', mimeType: 'image/png', url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
        }],
      },
    });
    const invoke = vi.fn(async () => {
      onAttempt?.();
      throw new Error('[INVALID_ARGS] workingDir does not exist');
    });
    const send = vi.fn(async () => true);
    Object.assign(window.electronAPI!, { deviceLink: { invoke } });
    await resumePersistedRemoteCreation(saved, send);
    expect(remoteProjectsStore.getCreationPreview(id)?.editAfterFailure).toBeTypeOf('function');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    return saved;
  }

  it('retries the failed state write without deleting the original or retrying creation', async () => {
    const id = 'retry-state-write';
    const saved = await saveFailedPreview(id, () => upsertMock.mockRejectedValueOnce(new Error('EIO')));
    expect(removeMock).not.toHaveBeenCalled();
    expect(storedRecords).toMatchObject([{ clientId: saved.clientId, state: 'failed', firstMessage: saved.firstMessage }]);
    expect(upsertMock.mock.calls.filter(([r]) => r.state === 'failed')).toHaveLength(2);
    remoteProjectsStore.clear();
  });

  it('keeps the only durable copy and the send barrier on persistent write failure', async () => {
    const id = 'failure-disk-unavailable';
    const saved = await saveFailedPreview(id, () => upsertMock.mockRejectedValue(new Error('ENOSPC')));
    await Promise.resolve();
    expect(removeMock).not.toHaveBeenCalled();
    expect(storedRecords).toMatchObject([{ clientId: saved.clientId, firstMessage: saved.firstMessage }]);
    expect(hasPersistedRemoteOutboxSession(id)).toBe(true);
    expect(hasPendingRemoteCreation(id)).toBe(false);
    expect(upsertMock.mock.calls.filter(([r]) => r.state === 'failed')).toHaveLength(2);
    remoteProjectsStore.clear();
  });

  it('does not retry a late failed state write after an account change', async () => {
    const id = 'late-failure';
    let rejectWrite!: (error: Error) => void;
    await saveFailedPreview(id, () => upsertMock.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectWrite = reject;
    })));
    setDataOwnerGeneration('owner-2');
    rejectWrite(new Error('EIO'));
    await Promise.resolve();
    await Promise.resolve();
    expect(upsertMock.mock.calls.filter(([r]) => r.state === 'failed')).toHaveLength(1);
    expect(removeMock).not.toHaveBeenCalled();
    remoteProjectsStore.clear();
  });

  it('does not restore an edited failure after retry succeeds despite a failed initial removal', async () => {
    const id = '5bb3bea0-e9c6-4d09-855d-9dfa4350f7dc';
    setComposerDraftOwner('owner-1');
    const saved = await saveFailedPreview(id);
    removeMock.mockRejectedValueOnce(new Error('EBUSY'));
    remoteProjectsStore.getCreationPreview(id)!.editAfterFailure!();
    const next = { ...saved, clientId: 'second', firstMessage: { ...saved.firstMessage, clientId: 'second', content: 'revised' } };
    await recordPendingRemoteCreation(next);
    expect(storedRecords).toMatchObject([{ clientId: 'second', state: 'queued' }]);
    completePendingRemoteCreation(id);
    expect(storedRecords).toEqual([]);
    resetDesktopRemoteOutboxForTest();
    const resume = vi.fn();
    registerDesktopRemoteOutboxHandlers({ onRehydrateCreation: resume });
    await hydrateDesktopRemoteOutbox('owner-1');
    expect(resume).not.toHaveBeenCalled();
  });

  it('keeps the copied attachment if its new URL arrives after the failure preview', async () => {
    const id = 'copy-completes-late';
    const saved = await saveFailedPreview(id);
    const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    updateRemoteCreationAttachments(id, [{
      id: 'kept-file', name: 'diagram.png', path: '/repo/diagram.png', ext: '.png',
      size: 1024, category: 'image', mimeType: 'image/png', url,
    }]);
    expect(storedRecords).toMatchObject([{
      state: 'failed', clientId: saved.clientId, firstMessage: { attachments: [{ url }] },
    }]);
    expect(hasPendingRemoteCreation(id)).toBe(false);
    remoteProjectsStore.clear();
  });

  it('stops a new attempt if the previous failure cannot be retired', async () => {
    const id = '4c6b51c0-764f-490b-a5b7-083407989ccd';
    setComposerDraftOwner('owner-1');
    const saved = await saveFailedPreview(id);
    removeMock.mockRejectedValue(new Error('EBUSY'));
    remoteProjectsStore.getCreationPreview(id)!.editAfterFailure!();
    upsertMock.mockClear();
    await expect(recordPendingRemoteCreation({
      ...saved, clientId: 'next', firstMessage: { ...saved.firstMessage, clientId: 'next' },
    })).rejects.toThrow('EBUSY');
    expect(upsertMock).not.toHaveBeenCalled();
    expect(storedRecords).toMatchObject([{ clientId: saved.clientId, state: 'failed' }]);
    expect(hasPendingRemoteCreation(id)).toBe(false);
  });

  it('does not write to a new account when the old creation cleanup returns late', async () => {
    const id = '1275fe0c-81ea-49b6-85ab-466da1c44087';
    setComposerDraftOwner('owner-1');
    const saved = await saveFailedPreview(id);
    removeMock.mockRejectedValueOnce(new Error('EBUSY'));
    remoteProjectsStore.getCreationPreview(id)!.editAfterFailure!();
    let finish!: () => void;
    removeMock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    upsertMock.mockClear();
    const retry = recordPendingRemoteCreation({
      ...saved, clientId: 'next', firstMessage: { ...saved.firstMessage, clientId: 'next' },
    });
    setDataOwnerGeneration('owner-2');
    finish();
    await expect(retry).rejects.toThrow('Remote outbox owner changed');
    expect(upsertMock).not.toHaveBeenCalled();
    expect(hasPendingRemoteCreation(id)).toBe(false);
  });

  it('restores a failed creation for editing across restarts without retrying or sending', async () => {
    const id = '18f1da7b-0ad5-4015-bf46-fa406beed021';
    setComposerDraftOwner('owner-1');
    const saved = await saveFailedPreview(id);
    expect(storedRecords).toEqual([expect.objectContaining({
      state: 'failed', clientId: saved.clientId, localSeq: saved.localSeq, firstMessage: saved.firstMessage,
    })]);
    const navigate = vi.fn();
    const completed = vi.fn();
    const send = vi.fn(async () => true);
    const invoke = vi.fn();
    Object.assign(window.electronAPI!, { deviceLink: { invoke } });
    upsertMock.mockClear();
    const restart = async () => {
      resetDesktopRemoteOutboxForTest();
      remoteProjectsStore.clear();
      let resumed: Promise<void> | undefined;
      registerDesktopRemoteOutboxHandlers({
        onRehydrateCreation: (record) => {
          resumed = resumePersistedRemoteCreation(record, send, { onEditAfterFailureNavigate: navigate });
        },
        onCreationCompleted: completed,
      });
      await hydrateDesktopRemoteOutbox('owner-1');
      await resumed;
      notifyRemoteOutboxReconnect('mac-mini');
      return remoteProjectsStore.getCreationPreview(id);
    };
    for (let i = 0; i < 2; i += 1) {
      const preview = await restart();
      expect(preview?.message.content).toBe(saved.firstMessage.content);
      expect(preview?.row.deviceLinkDeviceId).toBe(saved.deviceId);
      expect(preview?.editAfterFailure).toBeTypeOf('function');
      expect(hasPendingRemoteCreation(id)).toBe(false);
      expect(navigate).not.toHaveBeenCalled();
      expect(removeMock).not.toHaveBeenCalled();
    }
    remoteProjectsStore.getCreationPreview(id)!.editAfterFailure!();
    const draft = getComposerDraft(`remote-create-draft-${id}`);
    expect(composerDocumentToPlainText(draft!.text).trim()).toBe(saved.firstMessage.content);
    expect(draft?.attachments).toMatchObject([{ id: 'kept-file', url: saved.firstMessage.attachments![0]!.url }]);
    expect(navigate).toHaveBeenCalledWith(id);
    expect(removeMock).toHaveBeenCalledWith({ sessionId: id, clientId: saved.clientId, kind: 'creation' });
    expect(storedRecords).toEqual([]);
    expect(await restart()).toBeUndefined();
    expect(completed).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('keeps a failed creation editable offline but fences an old edit after an account switch', async () => {
    const id = '4e7b741a-3740-4d21-a847-3c82a0b27081';
    const saved = await saveFailedPreview(id);
    resetDesktopRemoteOutboxForTest();
    remoteProjectsStore.clear();
    Object.assign(window.electronAPI!, { deviceLink: undefined });
    const navigate = vi.fn();
    const send = vi.fn(async () => true);
    let resumed: Promise<void> | undefined;
    registerDesktopRemoteOutboxHandlers({ onRehydrateCreation: (record) => {
      resumed = resumePersistedRemoteCreation(record, send, { onEditAfterFailureNavigate: navigate });
    } });
    await hydrateDesktopRemoteOutbox('owner-1');
    await resumed;
    const edit = remoteProjectsStore.getCreationPreview(id)?.editAfterFailure;
    expect(edit).toBeTypeOf('function');
    setDataOwnerGeneration('owner-2');
    edit!();
    expect(navigate).not.toHaveBeenCalled();
    expect(getComposerDraft(`remote-create-draft-${id}`)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(storedRecords[0]?.clientId).toBe(saved.clientId);
    remoteProjectsStore.clear();
  });

  async function seedRestartedCreation(id: string) {
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId: id, clientId: `${id}-input`,
      title: 'Restarted task',
      createArgs: { id, agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      firstMessage: { clientId: `${id}-input`, content: 'deliver once after restart', createdAt: '2026-12-15T05:06:18.000Z', workingDir: '/repo' },
    });
    resetDesktopRemoteOutboxForTest();
    let resumed: Promise<void> | undefined;
    const dispatched: string[] = [];
    registerDesktopRemoteOutboxHandlers({ onRehydrateCreation: (record) => {
      resumed = resumePersistedRemoteCreation(record, async ({ firstMessage }) => {
        dispatched.push(firstMessage.clientId);
        return true;
      });
    } });
    await hydrateDesktopRemoteOutbox('owner-1');
    return { resumed: () => resumed!, dispatched };
  }

  const STANDBY_ERROR = '[DEVICE_LINK_STANDBY] device-link is owned by another instance on this machine; use that instance for remote control';

  it('keeps a restarted creation until local device-link ownership settles and creates it once', async () => {
    const id = 'sess-restart-ownership-pending';
    let ownershipReady = false;
    const getState = vi.fn(async () => ({ standby: false }));
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (!ownershipReady) throw new Error(STANDBY_ERROR);
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] not created yet');
      return { sessionId: id, workDir: '/repo' };
    });
    Object.assign(window.electronAPI!, { deviceLink: { invoke, getState } });

    const { resumed, dispatched } = await seedRestartedCreation(id);
    await vi.waitFor(() => expect(getState).toHaveBeenCalled());
    await vi.waitFor(() => expect(getPendingRemoteCreation(id)?.hostCreateStarted).toBe(true));
    expect(remoteProjectsStore.getCreationPreview(id)?.editAfterFailure).toBeUndefined();
    expect(storedRecords.some((r) => r.kind === 'creation' && r.sessionId === id)).toBe(true);
    expect(dispatched).toEqual([]);

    ownershipReady = true;
    notifyRemoteOutboxReconnect('mac-mini');
    await resumed();

    expect(invoke.mock.calls.filter((call) => call[1] === 'maker:create-session')).toHaveLength(2);
    expect(dispatched).toEqual([`${id}-input`]);
    expect(hasPendingRemoteCreation(id)).toBe(false);
    expect(remoteProjectsStore.getCreationPreview(id)).toBeUndefined();
  });

  it.each(['account-switch', 'cancel'] as const)('stops waiting for ownership after %s', async (action) => {
    const id = `sess-restart-ownership-${action}`;
    const getState = vi.fn(async () => ({ standby: false }));
    const invoke = vi.fn(async () => { throw new Error(STANDBY_ERROR); });
    Object.assign(window.electronAPI!, { deviceLink: { invoke, getState } });
    const { resumed, dispatched } = await seedRestartedCreation(id);
    await vi.waitFor(() => expect(getPendingRemoteCreation(id)?.hostCreateStarted).toBe(true));
    const attempts = invoke.mock.calls.length;
    if (action === 'cancel') completePendingRemoteCreation(id);
    else {
      setDataOwnerGeneration('owner-2');
      clearDesktopRemoteOutboxRuntimeState();
    }
    notifyRemoteOutboxReconnect('mac-mini');
    await resumed();
    expect(invoke).toHaveBeenCalledTimes(attempts);
    expect(dispatched).toEqual([]);
    if (action === 'account-switch') {
      expect(storedRecords.some((r) => r.kind === 'creation' && r.sessionId === id)).toBe(true);
    }
  });

  it('does not retry a restarted creation while another local instance really owns device-link', async () => {
    const id = 'sess-restart-real-standby';
    const getState = vi.fn(async () => ({ standby: true }));
    const invoke = vi.fn(async () => { throw new Error(STANDBY_ERROR); });
    Object.assign(window.electronAPI!, { deviceLink: { invoke, getState } });

    const { resumed, dispatched } = await seedRestartedCreation(id);
    await resumed();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(getState).toHaveBeenCalledTimes(1);
    expect(dispatched).toEqual([]);
    expect(typeof remoteProjectsStore.getCreationPreview(id)?.editAfterFailure).toBe('function');
  });

  function createWorktreeLedgerStub() {
    const records: unknown[] = [];
    return {
      api: {
        list: vi.fn(async () => ({ records: [...records], storageReadable: true })),
        register: vi.fn(async (record: unknown) => {
          const next = record as { deviceId?: string; sessionId?: string; recoveryKey?: string };
          const index = records.findIndex((item) => {
            const current = item as { deviceId?: string; sessionId?: string; recoveryKey?: string };
            return current.deviceId === next.deviceId && current.sessionId === next.sessionId
              && current.recoveryKey === next.recoveryKey;
          });
          if (index >= 0) records[index] = record;
          else records.push(record);
          return { persisted: true };
        }),
        forget: vi.fn(async (target: { deviceId?: string; sessionId?: string; recoveryKey?: string }) => {
          for (let index = records.length - 1; index >= 0; index -= 1) {
            const current = records[index] as typeof target;
            if (current.deviceId === target.deviceId && current.sessionId === target.sessionId
              && current.recoveryKey === target.recoveryKey) {
              records.splice(index, 1);
              break;
            }
          }
          return { persisted: true };
        }),
      },
    };
  }

  async function seedRestartedWorktreeCreation(id: string, worktree: { createdPath?: string; createdAt?: number }) {
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini', deviceName: 'Mac mini', sessionId: id, clientId: `${id}-input`,
      title: 'Restarted worktree task',
      createArgs: { id, agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo/base', model: 'fixture', effort: '', permissionMode: 'default', fastMode: false },
      firstMessage: { clientId: `${id}-input`, content: 'deliver once after restart', createdAt: '2026-12-15T05:06:18.000Z', workingDir: '/repo/base' },
      worktree: {
        enabled: true, workingDir: '/repo/base', baseRepo: '/repo/base', sourceBranch: 'HEAD',
        name: 'restarted-worktree', recoveryKey: 'rk-restarted-worktree-0001', supportsRecoveryKeyDiscard: true,
        ...worktree,
      },
    });
    resetDesktopRemoteOutboxForTest();
    let resumed: Promise<void> | undefined;
    const dispatched: string[] = [];
    registerDesktopRemoteOutboxHandlers({ onRehydrateCreation: (record) => {
      resumed = resumePersistedRemoteCreation(record, async ({ firstMessage }) => {
        dispatched.push(firstMessage.clientId);
        return true;
      });
    } });
    await hydrateDesktopRemoteOutbox('owner-1');
    return { resumed: () => resumed!, dispatched };
  }

  it('waits for local device-link ownership before resuming an unfilled worktree creation', async () => {
    const id = 'sess-restart-wt-ownership-pending';
    const worktreePath = '/repo/.cindy-worktrees/restarted-worktree';
    const ledger = createWorktreeLedgerStub();
    let ownershipReady = false;
    const getState = vi.fn(async () => ({ standby: false }));
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (!ownershipReady) throw new Error(STANDBY_ERROR);
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] not created yet');
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      if (channel === 'worktree:create') {
        const request = args[0] as { sessionId: string; name: string; baseRepo: string; sourceBranch: string; recoveryKey: string };
        return {
          ok: true,
          meta: {
            sessionId: request.sessionId, name: request.name, path: worktreePath,
            baseRepo: request.baseRepo, branch: `cindy/${request.name}`,
            sourceBranch: request.sourceBranch, createdAt: '2026-12-15T05:06:18.000Z',
            recoveryKey: request.recoveryKey,
          },
        };
      }
      if (channel === 'maker:create-session') return { sessionId: id, workDir: worktreePath };
      throw new Error(`unexpected channel ${channel}`);
    });
    Object.assign(window.electronAPI!, {
      deviceLink: { invoke, getState },
      remotePrecreatedWorktreeLedger: ledger.api,
    });

    const { resumed, dispatched } = await seedRestartedWorktreeCreation(id, {});
    await vi.waitFor(() => expect(getState).toHaveBeenCalled());
    expect(remoteProjectsStore.getCreationPreview(id)?.editAfterFailure).toBeUndefined();
    expect(dispatched).toEqual([]);

    ownershipReady = true;
    notifyRemoteOutboxReconnect('mac-mini');
    await resumed();

    expect(invoke.mock.calls.filter((call) => call[1] === 'maker:create-session')).toHaveLength(1);
    expect(dispatched).toEqual([`${id}-input`]);
    expect(hasPendingRemoteCreation(id)).toBe(false);
    expect(remoteProjectsStore.getCreationPreview(id)).toBeUndefined();
  });

  it.each([
    ['unfilled', {}, 1],
    ['precreated', { createdPath: '/repo/.cindy-worktrees/restarted-worktree', createdAt: 12345 }, 2],
  ] as const)('does not retry a restarted %s worktree creation while another local instance really owns device-link', async (label, worktree, expectedInvokeCalls) => {
    const id = `sess-restart-wt-real-standby-${label}`;
    const ledger = createWorktreeLedgerStub();
    const getState = vi.fn(async () => ({ standby: true }));
    const invoke = vi.fn(async () => { throw new Error(STANDBY_ERROR); });
    Object.assign(window.electronAPI!, {
      deviceLink: { invoke, getState },
      remotePrecreatedWorktreeLedger: ledger.api,
    });

    const { resumed, dispatched } = await seedRestartedWorktreeCreation(id, worktree);
    try {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
      await vi.waitFor(
        () => expect(typeof remoteProjectsStore.getCreationPreview(id)?.editAfterFailure).toBe('function'),
        { timeout: 1000 },
      );
      expect(invoke).toHaveBeenCalledTimes(expectedInvokeCalls);
      expect(dispatched).toEqual([]);
      await resumed();
    } finally {
      if (hasPendingRemoteCreation(id)) completePendingRemoteCreation(id);
      await resumed();
    }
  });

  it('persists worktree intent and precreated path and never silently creates a worktree task in the base repo on resume', async () => {
    setComposerDraftOwner('owner-1');
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-wt-1',
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/repo/base',
      model: 'claude-sonnet-4-5',
      effort: 'high',
      permissionMode: 'default',
      fastMode: false,
    };
    await previewRemoteCreation(
      {
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        remoteSessionId: 'sess-wt-1',
        workDir: '/repo/base',
        createArgs,
        nowIso: '2026-12-09T00:00:00.000Z',
        logTag: 'test-worktree',
        worktree: {
          enabled: true,
          workingDir: '/repo/base',
          baseRepo: '/repo/base',
          sourceBranch: 'main',
          recoveryKey: 'sess-wt-1',
          supportsRecoveryKeyDiscard: true,
        },
      },
      'Worktree task',
      {
        clientId: 'client-wt-1',
        role: 'user',
        content: 'work in isolated worktree',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    );
    expect(getPendingRemoteCreation('sess-wt-1')?.worktree?.enabled).toBe(true);

    updateRemoteCreationPrecreatedWorktree('sess-wt-1', {
      createdPath: '/repo/worktrees/feat-1',
      recoveryKey: 'rk-wt-1',
      createdAt: 12345,
      createArgs,
    });
    const updated = getPendingRemoteCreation('sess-wt-1');
    expect(updated?.worktree?.createdPath).toBe('/repo/worktrees/feat-1');
    expect(updated?.createArgs.workingDir).toBe('/repo/worktrees/feat-1');

    const invoke = vi.fn(async () => ({ sessionId: 'sess-wt-no-precreate' }));
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      deviceLink: { invoke },
    });

    await resumePersistedRemoteCreation(
      {
        kind: 'creation',
        id: 'creation:sess-wt-no-precreate:c1',
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        sessionId: 'sess-wt-no-precreate',
        clientId: 'c1',
        createdAt: 1000,
        updatedAt: 1000,
        localSeq: 1,
        state: 'queued',
        title: 'Unprecreated worktree task',
        createArgs: { ...createArgs, id: 'sess-wt-no-precreate', workingDir: '/repo/base' },
        firstMessage: {
          clientId: 'c1',
          content: 'must stay in worktree',
          createdAt: '2026-12-09T00:00:00.000Z',
          workingDir: '/repo/base',
        },
        worktree: {
          enabled: true,
          workingDir: '/repo/base',
          recoveryKey: 'rk-legacy',
        },
      },
      async () => true,
    );

    expect(invoke).not.toHaveBeenCalled();
    const preview = remoteProjectsStore.getCreationPreview('sess-wt-no-precreate');
    expect(typeof preview?.editAfterFailure).toBe('function');
    preview!.editAfterFailure!();
    expect(resolveProjectWorktreeEnabled(getNewMakerDraft(), '/repo/base')).toBe(true);
    const recovered = getComposerDraft('remote-create-draft-sess-wt-no-precreate');
    expect(composerDocumentToPlainText(recovered?.text ?? null).trim()).toBe(
      'must stay in worktree',
    );
  });

  it('persists and forwards resource mentions for recoverable remote first messages', async () => {
    const mentions = [
      { type: 'file' as const, name: 'README.md', path: '/repo/README.md' },
      { type: 'dir' as const, name: 'src', path: '/repo/src' },
    ];
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-mentions-1',
      agentKind: 'claude-code',
      workingDir: '/repo',
      workspaceKind: 'project',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'default',
    };

    await previewRemoteCreation(
      {
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        remoteSessionId: 'sess-mentions-1',
        workDir: '/repo',
        createArgs,
        nowIso: '2026-12-09T00:00:00.000Z',
        logTag: 'test',
        mentions,
      },
      'Mention task',
      {
        clientId: 'm-mentions-1',
        role: 'user',
        content: 'check these files',
        isStreaming: false,
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    );

    const saved = getPendingRemoteCreation('sess-mentions-1');
    expect(saved?.firstMessage.mentions).toEqual(mentions);

    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:create-session') {
        return { sessionId: 'sess-mentions-1', workDir: '/repo' };
      }
      return undefined;
    });
    (window.electronAPI as unknown as Record<string, unknown>).deviceLink = { invoke };

    const dispatchedMentions: unknown[] = [];
    await resumePersistedRemoteCreation(saved!, async ({ firstMessage }) => {
      dispatchedMentions.push(firstMessage.mentions);
      return true;
    });
    expect(dispatchedMentions).toEqual([mentions]);
  });

  it('restores first message draft when resumed creation dispatch returns false', async () => {
    setComposerDraftOwner('owner-1');
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-dispatch-false',
      agentKind: 'claude-code',
      workingDir: '/repo',
      workspaceKind: 'project',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'default',
    };
    await previewRemoteCreation(
      {
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        remoteSessionId: 'sess-dispatch-false',
        workDir: '/repo',
        createArgs,
        nowIso: '2026-12-09T00:00:00.000Z',
        logTag: 'test-dispatch-false',
      },
      'Fallback task',
      {
        clientId: 'm-dispatch-false',
        role: 'user',
        content: 'must restore on false dispatch',
        isStreaming: false,
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    );
    const saved = getPendingRemoteCreation('sess-dispatch-false')!;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:create-session') {
        return { sessionId: 'sess-dispatch-false', workDir: '/repo' };
      }
      return undefined;
    });
    (window.electronAPI as unknown as Record<string, unknown>).deviceLink = { invoke };

    await resumePersistedRemoteCreation(saved, async () => false);

    const restored = getComposerDraft('sess-dispatch-false');
    expect(composerDocumentToPlainText(restored?.text ?? null).trim()).toBe(
      'must restore on false dispatch',
    );
    expect(hasPendingRemoteCreation('sess-dispatch-false')).toBe(false);
  });

  it('persists collabOptions and restores remote collaboration before replaying recovered first message', async () => {
    setComposerDraftOwner('owner-1');
    const collabOptions = {
      workerAgent: 'codex',
      role: 'reviewer',
      label: 'reviewer',
      delegateTask: 'Audit auth boundaries',
      deferDelegateTask: true,
    };
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-collab-recover',
      agentKind: 'claude-code',
      workingDir: '/repo',
      workspaceKind: 'project',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'default',
    };
    await previewRemoteCreation(
      {
        deviceId: 'mac-mini',
        deviceName: 'Mac mini',
        remoteSessionId: 'sess-collab-recover',
        workDir: '/repo',
        createArgs,
        nowIso: '2026-12-09T00:00:00.000Z',
        logTag: 'test-collab-recover',
        collabOptions,
      },
      'Collab task',
      {
        clientId: 'm-collab-recover',
        role: 'user',
        content: 'Coordinate the refactor',
        isStreaming: false,
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    );

    const saved = getPendingRemoteCreation('sess-collab-recover')!;
    expect(saved.collabOptions).toEqual(collabOptions);

    const callOrder: string[] = [];
    let enableOrcaArgs: unknown[] | undefined;
    let dispatchAssignmentArgs: unknown[] | undefined;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      callOrder.push(channel);
      if (channel === 'maker:create-session') {
        return { sessionId: 'sess-collab-recover', workDir: '/repo' };
      }
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return [];
      }
      if (channel === 'maker:get-capabilities') {
        return {
          supportsOrcaWorkerPermissionMode: true,
          supportsDeferredOrcaUiAssignment: true,
        };
      }
      if (channel === 'maker:session:enable-orca') {
        enableOrcaArgs = args;
        return {
          teamId: 'team-1',
          workerSessionId: 'worker-sess-1',
          workerId: 'worker-1',
          dispatched: false,
          uiAssignmentSnapshotBeforeMs: 12345,
        };
      }
      if (channel === 'maker:worker:dispatch-ui-assignment') {
        dispatchAssignmentArgs = args;
        return { ok: true };
      }
      return undefined;
    });
    (window.electronAPI as unknown as Record<string, unknown>).deviceLink = { invoke };

    const setRuntimeSpy = vi.spyOn(makerChatStore, 'setSessionRuntime').mockImplementation(() => {});
    const sendSpy = vi.spyOn(makerChatStore, 'sendMessage').mockImplementation(async () => {
      callOrder.push('makerChatStore.sendMessage');
      return true;
    });

    try {
      await resumePersistedRemoteCreation(saved, dispatchRecoveredRemoteCreationFirstMessage);
      await Promise.resolve();
      await Promise.resolve();

      expect(callOrder.indexOf('maker:session:enable-orca')).toBeGreaterThan(-1);
      expect(callOrder.indexOf('makerChatStore.sendMessage')).toBeGreaterThan(
        callOrder.indexOf('maker:session:enable-orca'),
      );
      expect(callOrder.indexOf('maker:worker:dispatch-ui-assignment')).toBeGreaterThan(
        callOrder.indexOf('makerChatStore.sendMessage'),
      );
      expect(enableOrcaArgs?.[0]).toBe('sess-collab-recover');
      expect(enableOrcaArgs?.[1]).toMatchObject({
        workerAgent: 'codex',
        role: 'reviewer',
        deferDelegateTask: true,
      });
      expect(dispatchAssignmentArgs).toEqual([
        'sess-collab-recover',
        'worker-sess-1',
        'Audit auth boundaries',
        12345,
        true,
      ]);
      expect(hasPendingRemoteCreation('sess-collab-recover')).toBe(false);
    } finally {
      setRuntimeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('skips duplicate enableOrca when recovered remote creation already has a committed worker', async () => {
    setComposerDraftOwner('owner-1');
    const createArgs: DeviceLinkCreateArgs = {
      id: 'sess-collab-existing',
      agentKind: 'claude-code',
      workingDir: '/repo',
      workspaceKind: 'project',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'default',
    };
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return [{ sessionId: 'worker-existing-1', workerId: 'wk-1' }];
      }
      return undefined;
    });
    (window.electronAPI as unknown as Record<string, unknown>).deviceLink = { invoke };

    const setRuntimeSpy = vi.spyOn(makerChatStore, 'setSessionRuntime').mockImplementation(() => {});
    const sendSpy = vi.spyOn(makerChatStore, 'sendMessage').mockResolvedValue(true);

    try {
      const accepted = await dispatchRecoveredRemoteCreationFirstMessage({
        deviceId: 'mac-mini',
        sessionId: 'sess-collab-existing',
        workingDir: '/repo',
        createArgs,
        firstMessage: {
          clientId: 'm-collab-existing',
          content: 'Continue task',
          createdAt: '2026-12-09T00:00:00.000Z',
        },
        files: undefined,
        collabOptions: { workerAgent: 'codex', role: 'reviewer' },
      });

      expect(accepted).toBe(true);
      expect(invoke).not.toHaveBeenCalledWith(
        'mac-mini',
        'maker:session:enable-orca',
        expect.anything(),
      );
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally {
      setRuntimeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('skips remove IPC for empty or over-limit identifiers even before hydration', () => {
    const longAsyncAnswerId = `question-reply:answered:async-question:${'a'.repeat(36)}:${'b'.repeat(64)}`;
    expect(longAsyncAnswerId.length).toBeGreaterThan(128);

    removeRemoteOutboxMessage('sess-1', '');
    removeRemoteOutboxMessage('sess-1', '   ');
    removeRemoteOutboxMessage('   ', 'client-1');
    removeRemoteOutboxMessage('sess-1', longAsyncAnswerId);
    removeRemoteOutboxMessage('s'.repeat(161), 'client-1');
    removeRemoteOutboxSession('');
    removeRemoteOutboxSession('   ');
    removeRemoteOutboxSession('s'.repeat(161));

    expect(removeMock).not.toHaveBeenCalled();
    expect(removeSessionMock).not.toHaveBeenCalled();
  });

  it('gates message and session remove IPC by membership after hydration, including legacy composite disk ids', async () => {
    storedRecords.push({
      kind: 'message',
      id: 'message:sess-disk:c-disk',
      deviceId: 'mac-mini',
      sessionId: 'sess-disk',
      clientId: 'c-disk',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-disk',
        content: 'offline persisted',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    });

    await hydrateDesktopRemoteOutbox('owner-1');
    removeMock.mockClear();
    removeSessionMock.mockClear();

    removeRemoteOutboxMessage('sess-other', 'never-persisted');
    removeRemoteOutboxMessage('sess-disk', 'wrong-client');
    removeRemoteOutboxSession('sess-other');
    expect(removeMock).not.toHaveBeenCalled();
    expect(removeSessionMock).not.toHaveBeenCalled();

    removeRemoteOutboxMessage('sess-disk', 'c-disk');
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledWith({
      sessionId: 'sess-disk',
      clientId: 'c-disk',
      kind: 'message',
    });

    removeRemoteOutboxMessage('sess-disk', 'c-disk');
    expect(removeMock).toHaveBeenCalledTimes(1);

    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-live',
      clientId: 'c-live',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-live',
        content: 'live queued',
        createdAt: '2026-12-09T00:00:01.000Z',
      },
    });
    removeRemoteOutboxSession('sess-live');
    expect(removeSessionMock).toHaveBeenCalledTimes(1);
    expect(removeSessionMock).toHaveBeenCalledWith('sess-live');

    removeRemoteOutboxSession('sess-live');
    expect(removeSessionMock).toHaveBeenCalledTimes(1);
  });

  it('allows pre-hydration valid removes and prevents stale hydration list from resurrecting removed records', async () => {
    const diskRecord: DesktopRemoteOutboxRecord = {
      kind: 'message',
      id: 'message:sess-race:c-race',
      deviceId: 'mac-mini',
      sessionId: 'sess-race',
      clientId: 'c-race',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-race',
        content: 'confirmed while hydrating',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    };
    storedRecords.push(diskRecord);

    let resolveList!: (records: DesktopRemoteOutboxRecord[]) => void;
    listMock.mockImplementationOnce(
      () =>
        new Promise<DesktopRemoteOutboxRecord[]>((resolve) => {
          resolveList = resolve;
        }),
    );

    const rehydrated: string[] = [];
    registerDesktopRemoteOutboxHandlers({
      onRehydrateMessage: (rec) => rehydrated.push(rec.clientId),
    });

    const hydratePromise = hydrateDesktopRemoteOutbox('owner-1');
    removeRemoteOutboxMessage('sess-race', 'c-race');
    expect(removeMock).toHaveBeenCalledTimes(1);

    resolveList([diskRecord]);
    await hydratePromise;

    expect(rehydrated).toEqual([]);
    removeRemoteOutboxMessage('sess-race', 'c-race');
    expect(removeMock).toHaveBeenCalledTimes(1);
  });

  it('retains session hydration tombstones across new sends and creations until hydration finishes', async () => {
    const staleMessage: DesktopRemoteOutboxRecord = {
      kind: 'message',
      id: 'message:sess-clear-race:c-old',
      deviceId: 'mac-mini',
      sessionId: 'sess-clear-race',
      clientId: 'c-old',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-old',
        content: 'cleared before snapshot resolved',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    };
    const staleCreation: DesktopRemoteOutboxRecord = {
      kind: 'creation',
      id: 'creation:sess-create-race',
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-create-race',
      clientId: 'c-create-old',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 2,
      state: 'queued',
      title: 'Old creation',
      createArgs: { id: 'sess-create-race', agentKind: 'claude-code', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c-create-old',
        content: 'old creation',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    };
    const staleCreationFollowUp: DesktopRemoteOutboxRecord = {
      kind: 'message',
      id: 'message:sess-create-race:c-create-followup-old',
      deviceId: 'mac-mini',
      sessionId: 'sess-create-race',
      clientId: 'c-create-followup-old',
      createdAt: 1001,
      updatedAt: 1001,
      localSeq: 3,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-create-followup-old',
        content: 'stale follow-up for cleared creation session',
        createdAt: '2026-12-09T00:00:01.000Z',
      },
    };

    let resolveList!: (records: DesktopRemoteOutboxRecord[]) => void;
    listMock.mockImplementationOnce(
      () =>
        new Promise<DesktopRemoteOutboxRecord[]>((resolve) => {
          resolveList = resolve;
        }),
    );

    const rehydratedMessages: string[] = [];
    const rehydratedCreations: string[] = [];
    registerDesktopRemoteOutboxHandlers({
      onRehydrateMessage: (rec) => rehydratedMessages.push(rec.clientId),
      onRehydrateCreation: (rec) => rehydratedCreations.push(rec.clientId),
    });

    const hydratePromise = hydrateDesktopRemoteOutbox('owner-1');
    removeRemoteOutboxSession('sess-clear-race');
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-clear-race',
      clientId: 'c-new',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-new',
        content: 'new message after clear',
        createdAt: '2026-12-09T00:00:05.000Z',
      },
    });
    removeRemoteOutboxSession('sess-create-race');
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-create-race',
      clientId: 'c-create-new',
      title: 'New creation',
      createArgs: { id: 'sess-create-race', agentKind: 'claude-code', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c-create-new',
        content: 'new creation',
        createdAt: '2026-12-09T00:00:05.000Z',
      },
    });

    resolveList([staleMessage, staleCreation, staleCreationFollowUp]);
    await hydratePromise;

    expect(rehydratedMessages).toEqual([]);
    expect(rehydratedCreations).toEqual([]);
    expect(getPendingRemoteCreation('sess-create-race')?.clientId).toBe('c-create-new');

    removeMock.mockClear();
    removeRemoteOutboxMessage('sess-clear-race', 'c-old');
    removeRemoteOutboxMessage('sess-create-race', 'c-create-followup-old');
    expect(removeMock).not.toHaveBeenCalled();

    removeRemoteOutboxMessage('sess-clear-race', 'c-new');
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledWith({
      sessionId: 'sess-clear-race',
      clientId: 'c-new',
      kind: 'message',
    });
  });

  it('retries hydration after failure and suppresses untracked removes while signed out', async () => {
    listMock.mockRejectedValueOnce(new Error('transient read error'));
    await hydrateDesktopRemoteOutbox('owner-1');

    removeRemoteOutboxMessage('sess-unhydrated', 'c-valid');
    expect(removeMock).toHaveBeenCalledTimes(1);

    removeMock.mockClear();
    await hydrateDesktopRemoteOutbox('owner-1');
    expect(listMock).toHaveBeenCalledTimes(2);

    removeRemoteOutboxMessage('sess-unhydrated', 'c-valid');
    expect(removeMock).not.toHaveBeenCalled();

    clearDesktopRemoteOutboxRuntimeState();
    await hydrateDesktopRemoteOutbox(null);
    removeRemoteOutboxMessage('sess-signed-out', 'c-valid');
    removeRemoteOutboxSession('sess-signed-out');
    expect(removeMock).not.toHaveBeenCalled();
    expect(removeSessionMock).not.toHaveBeenCalled();
  });

  it('retries failed message and session removes after hydration while fencing stale success tokens', async () => {
    storedRecords.push(
      {
        kind: 'message',
        id: 'message:sess-retry:c-retry',
        deviceId: 'mac-mini',
        sessionId: 'sess-retry',
        clientId: 'c-retry',
        createdAt: 1000,
        updatedAt: 1000,
        localSeq: 1,
        deliveryMode: 'queue',
        state: 'queued',
        queued: {
          clientId: 'c-retry',
          content: 'retry message remove',
          createdAt: '2026-12-09T00:00:00.000Z',
        },
      },
      {
        kind: 'message',
        id: 'message:sess-retry-s:c-retry-s',
        deviceId: 'mac-mini',
        sessionId: 'sess-retry-s',
        clientId: 'c-retry-s',
        createdAt: 1001,
        updatedAt: 1001,
        localSeq: 2,
        deliveryMode: 'queue',
        state: 'queued',
        queued: {
          clientId: 'c-retry-s',
          content: 'retry session remove',
          createdAt: '2026-12-09T00:00:01.000Z',
        },
      },
    );

    await hydrateDesktopRemoteOutbox('owner-1');
    removeMock.mockClear();
    removeSessionMock.mockClear();

    removeMock.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] boundary'));
    removeRemoteOutboxMessage('sess-retry', 'c-retry');
    await Promise.resolve();
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(hasPersistedRemoteOutboxMessage('sess-retry', 'c-retry')).toBe(true);
    expect(storedRecords.some((r) => r.clientId === 'c-retry')).toBe(true);

    let resolveOlder!: (ok: boolean) => void;
    removeMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveOlder = resolve;
        }),
    );
    removeMock.mockRejectedValueOnce(new Error('[INTERNAL] newer remove failed'));

    removeRemoteOutboxMessage('sess-retry', 'c-retry');
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-retry',
      clientId: 'c-retry',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-retry',
        content: 'repersisted retry message',
        createdAt: '2026-12-09T00:00:02.000Z',
      },
    });
    removeRemoteOutboxMessage('sess-retry', 'c-retry');
    resolveOlder(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledTimes(3);
    expect(hasPersistedRemoteOutboxMessage('sess-retry', 'c-retry')).toBe(true);

    removeRemoteOutboxMessage('sess-retry', 'c-retry');
    await Promise.resolve();
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledTimes(4);
    expect(hasPersistedRemoteOutboxMessage('sess-retry', 'c-retry')).toBe(false);
    expect(storedRecords.some((r) => r.clientId === 'c-retry')).toBe(false);

    removeRemoteOutboxMessage('sess-retry', 'c-retry');
    expect(removeMock).toHaveBeenCalledTimes(4);

    let rejectInFlight!: (err: Error) => void;
    removeMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectInFlight = reject;
        }),
    );
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-retry',
      clientId: 'c-inflight-retry',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-inflight-retry',
        content: 'coalesced retry while in flight',
        createdAt: '2026-12-09T00:00:03.000Z',
      },
    });
    removeRemoteOutboxMessage('sess-retry', 'c-inflight-retry');
    removeRemoteOutboxMessage('sess-retry', 'c-inflight-retry');
    expect(removeMock).toHaveBeenCalledTimes(5);
    rejectInFlight(new Error('[PRECONDITION_FAILED] transient'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledTimes(6);
    expect(hasPersistedRemoteOutboxMessage('sess-retry', 'c-inflight-retry')).toBe(false);
    expect(storedRecords.some((r) => r.clientId === 'c-inflight-retry')).toBe(false);

    removeSessionMock.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] boundary'));
    removeRemoteOutboxSession('sess-retry-s');
    await Promise.resolve();
    await Promise.resolve();
    expect(removeSessionMock).toHaveBeenCalledTimes(1);
    expect(hasPersistedRemoteOutboxSession('sess-retry-s')).toBe(true);

    removeRemoteOutboxSession('sess-retry-s');
    await Promise.resolve();
    await Promise.resolve();
    expect(removeSessionMock).toHaveBeenCalledTimes(2);
    expect(hasPersistedRemoteOutboxSession('sess-retry-s')).toBe(false);
    expect(storedRecords.some((r) => r.sessionId === 'sess-retry-s')).toBe(false);

    removeRemoteOutboxSession('sess-retry-s');
    expect(removeSessionMock).toHaveBeenCalledTimes(2);
  });

  it('supports forced cross-window removes after hydration while enforcing shared ID bounds and signed-out guard', async () => {
    await hydrateDesktopRemoteOutbox('owner-1');
    removeMock.mockClear();
    removeSessionMock.mockClear();

    const longClientId = `question-reply:answered:async-question:${'a'.repeat(36)}:${'b'.repeat(64)}`;
    removeRemoteOutboxMessage('sess-win-a', longClientId, { force: true });
    removeRemoteOutboxMessage('sess-win-a', '', { force: true });
    removeRemoteOutboxSession('   ', { force: true });
    expect(removeMock).not.toHaveBeenCalled();
    expect(removeSessionMock).not.toHaveBeenCalled();

    removeRemoteOutboxMessage('sess-win-a', 'c-win-a', { force: true });
    removeRemoteOutboxSession('sess-win-a', { force: true });
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeSessionMock).toHaveBeenCalledTimes(1);

    clearDesktopRemoteOutboxRuntimeState();
    await hydrateDesktopRemoteOutbox(null);
    removeMock.mockClear();
    removeSessionMock.mockClear();
    removeRemoteOutboxMessage('sess-win-a', 'c-win-a', { force: true });
    removeRemoteOutboxSession('sess-win-a', { force: true });
    expect(removeMock).not.toHaveBeenCalled();
    expect(removeSessionMock).not.toHaveBeenCalled();
  });

  it('prevents stale hydration snapshot from resurrecting creations completed or failed during hydration', async () => {
    const staleComplete: DesktopRemoteOutboxRecord = {
      kind: 'creation',
      id: 'creation:sess-complete-hydrating',
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-complete-hydrating',
      clientId: 'c-complete',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      state: 'queued',
      title: 'Complete during hydrate',
      createArgs: { id: 'sess-complete-hydrating', agentKind: 'claude-code', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c-complete',
        content: 'complete',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    };
    const staleFail: DesktopRemoteOutboxRecord = {
      kind: 'creation',
      id: 'creation:sess-fail-hydrating',
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-fail-hydrating',
      clientId: 'c-fail',
      createdAt: 1001,
      updatedAt: 1001,
      localSeq: 2,
      state: 'queued',
      title: 'Fail during hydrate',
      createArgs: { id: 'sess-fail-hydrating', agentKind: 'claude-code', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c-fail',
        content: 'fail',
        createdAt: '2026-12-09T00:00:01.000Z',
      },
    };

    storedRecords.push(staleComplete, staleFail);

    let resolveList!: (records: DesktopRemoteOutboxRecord[]) => void;
    listMock.mockImplementationOnce(
      () =>
        new Promise<DesktopRemoteOutboxRecord[]>((resolve) => {
          resolveList = resolve;
        }),
    );

    const rehydratedCreations: string[] = [];
    registerDesktopRemoteOutboxHandlers({
      onRehydrateCreation: (rec) => rehydratedCreations.push(rec.sessionId),
    });

    const hydratePromise = hydrateDesktopRemoteOutbox('owner-1');
    completePendingRemoteCreation('sess-complete-hydrating');
    failPendingRemoteCreation('sess-fail-hydrating');

    resolveList([staleComplete, staleFail]);
    await hydratePromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(rehydratedCreations).toEqual([]);
    expect(hasPendingRemoteCreation('sess-complete-hydrating')).toBe(false);
    expect(hasPendingRemoteCreation('sess-fail-hydrating')).toBe(false);
    expect(storedRecords).toEqual([]);

    clearDesktopRemoteOutboxRuntimeState();
    await hydrateDesktopRemoteOutbox('owner-1');
    expect(rehydratedCreations).toEqual([]);
    expect(hasPendingRemoteCreation('sess-complete-hydrating')).toBe(false);
    expect(hasPendingRemoteCreation('sess-fail-hydrating')).toBe(false);
  });

  it('does not coalesce forced cleanups behind in-flight removes and preserves failed session removal obligations across intervening persists', async () => {
    storedRecords.push({
      kind: 'message',
      id: 'message:sess-interleave:c-old',
      deviceId: 'mac-mini',
      sessionId: 'sess-interleave',
      clientId: 'c-old',
      createdAt: 1000,
      updatedAt: 1000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-old',
        content: 'old message',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    });
    await hydrateDesktopRemoteOutbox('owner-1');
    removeMock.mockClear();
    removeSessionMock.mockClear();

    removeSessionMock.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] transient'));
    removeRemoteOutboxSession('sess-interleave');
    await Promise.resolve();
    await Promise.resolve();
    expect(hasPersistedRemoteOutboxSession('sess-interleave')).toBe(true);
    expect(hasPersistedRemoteOutboxMessage('sess-interleave', 'c-old')).toBe(true);

    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-interleave',
      clientId: 'c-new',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-new',
        content: 'new message after failed clear',
        createdAt: '2026-12-09T00:00:01.000Z',
      },
    });
    await Promise.resolve();
    removeRemoteOutboxMessage('sess-interleave', 'c-new');
    await Promise.resolve();
    await Promise.resolve();
    expect(hasPersistedRemoteOutboxSession('sess-interleave')).toBe(true);
    expect(hasPersistedRemoteOutboxMessage('sess-interleave', 'c-old')).toBe(true);

    removeRemoteOutboxSession('sess-interleave');
    await Promise.resolve();
    await Promise.resolve();
    expect(storedRecords.filter((r) => r.sessionId === 'sess-interleave')).toEqual([]);
    expect(hasPersistedRemoteOutboxSession('sess-interleave')).toBe(false);
    expect(hasPersistedRemoteOutboxMessage('sess-interleave', 'c-old')).toBe(false);

    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-cleanup',
      clientId: 'c-a',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-a',
        content: 'msg a',
        createdAt: '2026-12-09T00:00:02.000Z',
      },
    });
    await Promise.resolve();
    removeMock.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] msg a'));
    removeRemoteOutboxMessage('sess-cleanup', 'c-a');
    await Promise.resolve();
    await Promise.resolve();
    expect(hasPersistedRemoteOutboxMessage('sess-cleanup', 'c-a')).toBe(true);

    let resolveSessionCleanup!: (count: number) => void;
    removeSessionMock.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveSessionCleanup = resolve;
        }),
    );
    removeRemoteOutboxSession('sess-cleanup');
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-cleanup',
      clientId: 'c-b',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-b',
        content: 'msg b',
        createdAt: '2026-12-09T00:00:03.000Z',
      },
    });
    resolveSessionCleanup(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(hasPersistedRemoteOutboxMessage('sess-cleanup', 'c-a')).toBe(false);
    expect(hasPersistedRemoteOutboxMessage('sess-cleanup', 'c-b')).toBe(true);

    removeMock.mockClear();
    removeSessionMock.mockClear();

    let resolveForceSession1!: (count: number) => void;
    removeSessionMock.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveForceSession1 = resolve;
        }),
    );
    removeRemoteOutboxSession('sess-force-race', { force: true });
    storedRecords.push({
      kind: 'message',
      id: 'message:sess-force-race:c-win-a',
      deviceId: 'mac-mini',
      sessionId: 'sess-force-race',
      clientId: 'c-win-a',
      createdAt: 2000,
      updatedAt: 2000,
      localSeq: 10,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-win-a',
        content: 'window A write during in-flight forced session clear',
        createdAt: '2026-12-09T00:00:04.000Z',
      },
    });
    removeRemoteOutboxSession('sess-force-race', { force: true });
    resolveForceSession1(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(removeSessionMock).toHaveBeenCalledTimes(2);
    expect(storedRecords.filter((r) => r.sessionId === 'sess-force-race')).toEqual([]);

    let resolveForceMsg1!: (ok: boolean) => void;
    removeMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveForceMsg1 = resolve;
        }),
    );
    removeRemoteOutboxMessage('sess-force-msg', 'c-win-a-msg', { force: true });
    storedRecords.push({
      kind: 'message',
      id: 'message:sess-force-msg:c-win-a-msg',
      deviceId: 'mac-mini',
      sessionId: 'sess-force-msg',
      clientId: 'c-win-a-msg',
      createdAt: 2001,
      updatedAt: 2001,
      localSeq: 11,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-win-a-msg',
        content: 'window A write during in-flight forced message remove',
        createdAt: '2026-12-09T00:00:05.000Z',
      },
    });
    removeRemoteOutboxMessage('sess-force-msg', 'c-win-a-msg', { force: true });
    resolveForceMsg1(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledTimes(2);
    expect(storedRecords.filter((r) => r.sessionId === 'sess-force-msg')).toEqual([]);

    removeSessionMock.mockClear();
    let rejectCoalescedSession!: (err: Error) => void;
    removeSessionMock.mockImplementationOnce(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectCoalescedSession = reject;
        }),
    );
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-no-wipe',
      clientId: 'c-before',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-before',
        content: 'before clear',
        createdAt: '2026-12-09T00:00:06.000Z',
      },
    });
    await Promise.resolve();
    removeRemoteOutboxSession('sess-no-wipe');
    removeRemoteOutboxSession('sess-no-wipe');
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-no-wipe',
      clientId: 'c-after',
      deliveryMode: 'queue',
      queued: {
        clientId: 'c-after',
        content: 'must not be wiped by stale session retry',
        createdAt: '2026-12-09T00:00:07.000Z',
      },
    });
    await Promise.resolve();
    rejectCoalescedSession(new Error('[PRECONDITION_FAILED] stale session clear'));
    await Promise.resolve();
    await Promise.resolve();
    expect(removeSessionMock).toHaveBeenCalledTimes(1);
    expect(storedRecords.some((r) => r.sessionId === 'sess-no-wipe' && r.clientId === 'c-after')).toBe(true);
    expect(hasPersistedRemoteOutboxMessage('sess-no-wipe', 'c-after')).toBe(true);
    expect(hasPersistedRemoteOutboxMessage('sess-no-wipe', 'c-before')).toBe(true);

    clearDesktopRemoteOutboxRuntimeState();
    storedRecords.length = 0;
    const diskMsgDuringHydrate: DesktopRemoteOutboxRecord = {
      kind: 'message',
      id: 'message:sess-hyd-fail:c-hyd-old',
      deviceId: 'mac-mini',
      sessionId: 'sess-hyd-fail',
      clientId: 'c-hyd-old',
      createdAt: 3000,
      updatedAt: 3000,
      localSeq: 1,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c-hyd-old',
        content: 'disk msg during failed hydration session remove',
        createdAt: '2026-12-09T00:00:08.000Z',
      },
    };
    storedRecords.push(diskMsgDuringHydrate);
    let resolveHydrateList!: (records: DesktopRemoteOutboxRecord[]) => void;
    listMock.mockImplementationOnce(
      () =>
        new Promise<DesktopRemoteOutboxRecord[]>((resolve) => {
          resolveHydrateList = resolve;
        }),
    );
    removeSessionMock.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] hydrate clear failed'));
    const hydrateFailSessionPromise = hydrateDesktopRemoteOutbox('owner-1');
    removeRemoteOutboxSession('sess-hyd-fail');
    await Promise.resolve();
    await Promise.resolve();
    resolveHydrateList([diskMsgDuringHydrate]);
    await hydrateFailSessionPromise;
    expect(hasPersistedRemoteOutboxMessage('sess-hyd-fail', 'c-hyd-old')).toBe(true);
    removeRemoteOutboxMessage('sess-hyd-fail', 'c-hyd-old');
    await Promise.resolve();
    await Promise.resolve();
    expect(storedRecords.filter((r) => r.sessionId === 'sess-hyd-fail')).toEqual([]);

    clearDesktopRemoteOutboxRuntimeState();
    storedRecords.length = 0;
    const creationRetryRecord: DesktopRemoteOutboxRecord = {
      kind: 'creation',
      id: 'creation:sess-create-reject',
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-create-reject',
      clientId: 'c-create-reject',
      createdAt: 4000,
      updatedAt: 4000,
      localSeq: 1,
      state: 'queued',
      title: 'Creation whose remove fails during hydrate',
      createArgs: { id: 'sess-create-reject', agentKind: 'claude-code', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c-create-reject',
        content: 'create retry',
        createdAt: '2026-12-09T00:00:09.000Z',
      },
    };
    storedRecords.push(creationRetryRecord);
    let resolveCreationRetryList!: (records: DesktopRemoteOutboxRecord[]) => void;
    listMock.mockImplementationOnce(
      () =>
        new Promise<DesktopRemoteOutboxRecord[]>((resolve) => {
          resolveCreationRetryList = resolve;
        }),
    );
    const hydrateCreationRetryPromise = hydrateDesktopRemoteOutbox('owner-1');
    await recordPendingRemoteCreation({
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 'sess-create-reject',
      clientId: 'c-create-reject',
      title: 'Creation whose remove fails during hydrate',
      createArgs: { id: 'sess-create-reject', agentKind: 'claude-code', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c-create-reject',
        content: 'create retry',
        createdAt: '2026-12-09T00:00:09.000Z',
      },
    });
    removeMock.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] create remove failed'));
    completePendingRemoteCreation('sess-create-reject');
    await Promise.resolve();
    await Promise.resolve();
    resolveCreationRetryList([creationRetryRecord]);
    await hydrateCreationRetryPromise;
    await Promise.resolve();
    await Promise.resolve();
    expect(storedRecords.filter((r) => r.sessionId === 'sess-create-reject')).toEqual([]);
  });
});


describe('desktop remote outbox auto delivery mode', () => {
  let storedRecords: DesktopRemoteOutboxRecord[] = [];
  let upsertMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    storedRecords = [];
    resetDesktopRemoteOutboxForTest();
    setDataOwnerGeneration('owner-1');
    upsertMock = vi.fn(async (record: DesktopRemoteOutboxRecord) => {
      storedRecords = storedRecords.filter(
        (item) => !(item.kind === record.kind && item.sessionId === record.sessionId && item.clientId === record.clientId),
      );
      storedRecords.push(record);
      return record;
    });
    Object.assign(window, {
      electronAPI: {
        remoteOutbox: {
          list: vi.fn(async () => [...storedRecords]),
          upsert: upsertMock,
          remove: vi.fn(async () => undefined),
          removeSession: vi.fn(async () => undefined),
        },
      },
    });
  });

  afterEach(() => {
    resetDesktopRemoteOutboxForTest();
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('persists and rehydrates the auto delivery mode', async () => {
    persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-auto-1',
      clientId: 'msg-auto-1',
      deliveryMode: 'auto',
      queued: {
        clientId: 'msg-auto-1',
        content: 'auto insert or queue',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    });
    await Promise.resolve();
    expect(storedRecords[0]?.kind === 'message' && storedRecords[0].deliveryMode).toBe('auto');

    resetDesktopRemoteOutboxForTest();
    const rehydrated: Array<{ clientId: string; deliveryMode: string }> = [];
    registerDesktopRemoteOutboxHandlers({
      onRehydrateMessage: (rec) => {
        rehydrated.push({ clientId: rec.clientId, deliveryMode: rec.deliveryMode });
      },
    });
    await hydrateDesktopRemoteOutbox('owner-1');
    expect(rehydrated).toEqual([{ clientId: 'msg-auto-1', deliveryMode: 'auto' }]);
  });

  it('keeps the auto delivery mode when dispatch state is persisted before rehydration', async () => {
    await persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-auto-dispatch',
      clientId: 'msg-auto-dispatch',
      deliveryMode: 'auto',
      queued: {
        clientId: 'msg-auto-dispatch',
        content: 'auto survives dispatch state',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    });
    expect(await persistRemoteDispatchState('sess-auto-dispatch', 'msg-auto-dispatch', 'mac-mini', undefined, 'confirming')).toBe(true);
    const stored = storedRecords.find((record) => record.kind === 'message' && record.sessionId === 'sess-auto-dispatch');
    expect(stored?.kind === 'message' && stored.deliveryMode).toBe('auto');
    expect(stored?.kind === 'message' && stored.state).toBe('confirming');
    expect(await persistRemoteDispatchState('sess-auto-dispatch', 'msg-auto-dispatch', 'mac-mini', undefined, 'queued')).toBe(true);
    const restored = storedRecords.find((record) => record.kind === 'message' && record.sessionId === 'sess-auto-dispatch');
    expect(restored?.kind === 'message' && restored.deliveryMode).toBe('auto');
  });

  it('persists the queue delivery mode when an explicit steer falls back to queue', async () => {
    await persistRemoteOutboxMessage({
      deviceId: 'mac-mini',
      sessionId: 'sess-steer-fallback',
      clientId: 'msg-steer-fallback',
      deliveryMode: 'steer',
      queued: {
        clientId: 'msg-steer-fallback',
        content: 'steer falls back to queue',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    });
    expect(await persistRemoteDispatchState(
      'sess-steer-fallback', 'msg-steer-fallback', 'mac-mini', undefined, 'queued', 'queue',
    )).toBe(true);
    const stored = storedRecords.find((record) => record.kind === 'message' && record.sessionId === 'sess-steer-fallback');
    expect(stored?.kind === 'message' && stored.deliveryMode).toBe('queue');
  });
});
