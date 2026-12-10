// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopRemoteOutboxRecord } from '../../main/maker-host/remoteOutboxStoreCore';
import {
  clearDesktopRemoteOutboxRuntimeState,
  completePendingRemoteCreation,
  getPendingRemoteCreation,
  hasPendingRemoteCreation,
  hydrateDesktopRemoteOutbox,
  notifyRemoteOutboxReconnect,
  persistRemoteOutboxMessage,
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
    previewRemoteCreation(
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
    recordPendingRemoteCreation({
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
    recordPendingRemoteCreation({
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
    previewRemoteCreation(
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

    previewRemoteCreation(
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
    previewRemoteCreation(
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
    previewRemoteCreation(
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
    recordPendingRemoteCreation({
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
});
