// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecondaryWindowAssignment } from '../../../../shared/secondaryWindow';

const mocks = vi.hoisted(() => ({
  getBootDeviceId: vi.fn<() => string | null>(),
  getBootSessionId: vi.fn<() => string | null>(),
  getBootMessageClientId: vi.fn<() => string | null>(),
  getVisibleMergedRemoteSessions: vi.fn<() => Array<Record<string, unknown>>>(),
  getSessionFor: vi.fn(),
  getLocalSession: vi.fn(),
  navigate: vi.fn(),
  addSessionDetail: vi.fn(),
  resolveSessionRoute: vi.fn(),
  syncActiveTurnsFromMain: vi.fn(),
  reloadMessages: vi.fn(),
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  clearDesktopRemoteOutboxRuntimeState: vi.fn(),
  hydrateDesktopRemoteOutbox: vi.fn(async () => {}),
  getSessionDeviceId: vi.fn<() => string | undefined>(() => undefined),
  isRemoteDeviceMarkedDisconnected: vi.fn<() => boolean>(() => false),
  waitingForAssignment: false,
  hotAssignment: null as SecondaryWindowAssignment | null,
  assignmentListeners: new Set<() => void>(),
}));

vi.mock('@/features/bots/botStore', () => ({
  getBotProfiles: () => [],
  ensureBotProfilesLoaded: async () => [{
    id: 'buddy',
    sessions: [
      { id: 'main', role: 'canonical' },
      { id: 'topic', role: 'thread', status: 'active', threadRoot: { rootClientId: 'root', rootSessionId: 'main' } },
    ],
  }],
}));

vi.mock('@/lib/sessionService', async (original) => ({
  ...await original<typeof import('@/lib/sessionService')>(),
  get: mocks.getLocalSession,
  resolveReferences: async ([sessionId]: string[]) => [{ sessionId, state: 'missing' }],
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    syncActiveTurnsFromMain: mocks.syncActiveTurnsFromMain,
    reloadMessages: mocks.reloadMessages,
    cancelRemoteOptimisticSendsForDataOwnerBoundary: mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary,
  },
}));

vi.mock('@/lib/desktopRemoteOutbox', () => ({
  clearDesktopRemoteOutboxRuntimeState: mocks.clearDesktopRemoteOutboxRuntimeState,
  hydrateDesktopRemoteOutbox: mocks.hydrateDesktopRemoteOutbox,
}));

vi.mock('@/lib/secondaryWindow', () => ({
  getBootDeviceId: mocks.getBootDeviceId,
  getBootSessionId: mocks.getBootSessionId,
  getBootMessageClientId: mocks.getBootMessageClientId,
  getSecondaryWindowAssignment: () => mocks.hotAssignment,
  isSecondaryWindowWaitingForAssignment: () => mocks.waitingForAssignment,
  subscribeSecondaryWindowAssignment: (listener: () => void) => {
    mocks.assignmentListeners.add(listener);
    return () => {
      mocks.assignmentListeners.delete(listener);
    };
  },
  applySecondaryWindowAssignment: (payload: SecondaryWindowAssignment) => {
    mocks.hotAssignment = payload;
    mocks.waitingForAssignment = false;
    mocks.getBootSessionId.mockReturnValue(payload.sessionId);
    mocks.getBootDeviceId.mockReturnValue(payload.deviceId ?? null);
    mocks.getBootMessageClientId.mockReturnValue(payload.messageClientId ?? null);
    for (const listener of mocks.assignmentListeners) listener();
  },
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: mocks.getSessionDeviceId,
  isRemoteDeviceMarkedDisconnected: mocks.isRemoteDeviceMarkedDisconnected,
  remoteProjectsStore: {
    getDeviceList: () => [{ deviceId: 'device-remote', deviceName: 'Remote Mac' }],
    getDeviceName: () => 'Host',
    getSessionDeviceId: mocks.getSessionDeviceId,
    captureSessionRead: () => Object.assign(() => true, { mergeActivity: (row: unknown) => row }),
    getDeviceSessions: mocks.getVisibleMergedRemoteSessions,
    getVisibleMergedRemoteSessions: mocks.getVisibleMergedRemoteSessions,
    pinSessionOrigin: vi.fn(),
    addSessionDetail: mocks.addSessionDetail,
  },
}));

vi.mock('@/lib/makerTransport', () => ({
  getSessionOnDevice: mocks.getSessionFor,
}));

vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: mocks.resolveSessionRoute,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { rememberCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { SecondaryWindowBootGate } from '../SecondaryWindowBootGate';

describe('SecondaryWindowBootGate', () => {
  beforeEach(() => {
    mocks.getBootDeviceId.mockReset();
    mocks.getBootSessionId.mockReset();
    mocks.getBootMessageClientId.mockReturnValue(null);
    mocks.getVisibleMergedRemoteSessions.mockReset();
    mocks.getSessionFor.mockReset();
    mocks.navigate.mockReset();
    mocks.addSessionDetail.mockReset();
    mocks.resolveSessionRoute.mockReset();
    mocks.syncActiveTurnsFromMain.mockReset();
    mocks.reloadMessages.mockReset();
    mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary.mockReset();
    mocks.clearDesktopRemoteOutboxRuntimeState.mockReset();
    mocks.hydrateDesktopRemoteOutbox.mockReset().mockResolvedValue(undefined);
    mocks.getSessionDeviceId.mockReset().mockReturnValue(undefined);
    mocks.isRemoteDeviceMarkedDisconnected.mockReset().mockReturnValue(false);
    mocks.waitingForAssignment = false;
    mocks.hotAssignment = null;
    mocks.assignmentListeners.clear();
    mocks.getBootSessionId.mockReturnValue('worker-remote');
    mocks.getBootDeviceId.mockReturnValue('device-remote');
    mocks.getVisibleMergedRemoteSessions.mockReturnValue([]);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    setDataOwnerGeneration(null);
  });

  it('restores the local thread and reply when a new window has no cached buddies', async () => {
    mocks.getBootSessionId.mockReturnValue('topic');
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.getBootMessageClientId.mockReturnValue('reply-2');
    mocks.getLocalSession.mockResolvedValueOnce({ id: 'topic', source: 'bot', status: 'active' });
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/topic');
    render(<SecondaryWindowBootGate />);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/buddy/session/main?thread=topic', {
      replace: true,
      state: { searchJump: {
        kind: 'conversation-search', sessionId: 'topic', messageId: 'reply-2',
        messageIdKind: 'clientId', messageClientId: 'reply-2',
      } },
    }));
  });

  it('opens /cc-agent/new directly and preserves generic workspace and device inheritance state', async () => {
    mocks.getBootSessionId.mockReturnValue('/cc-agent/new');
    mocks.getBootDeviceId.mockReturnValue(null);
    setDataOwnerGeneration('owner-boot', 1);
    rememberCreatedTaskWorkspace('owner-boot', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/repo/demo',
    });

    render(<SecondaryWindowBootGate />);
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        replace: true,
        state: { workspacePrompt: 'generic', restoreLastCreatedWorkspace: true },
      }),
    );
    expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();

    cleanup();
    mocks.navigate.mockReset();
    mocks.getBootDeviceId.mockReturnValue('local');
    render(<SecondaryWindowBootGate />);
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        replace: true,
        state: {
          workspacePrompt: 'generic',
          dialogueTargetRequest: expect.objectContaining({
            deviceId: null,
            deviceName: null,
            preserveWorkspaceIfSameDevice: true,
          }),
        },
      }),
    );

    cleanup();
    mocks.navigate.mockReset();
    mocks.getBootDeviceId.mockReturnValue('device-remote');
    render(<SecondaryWindowBootGate />);
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        replace: true,
        state: {
          workspacePrompt: 'generic',
          dialogueTargetRequest: expect.objectContaining({
            deviceId: 'device-remote',
            deviceName: 'Remote Mac',
            preserveWorkspaceIfSameDevice: true,
          }),
        },
      }),
    );
    expect(mocks.getSessionFor).not.toHaveBeenCalled();

    cleanup();
    mocks.navigate.mockReset();
    mocks.getBootSessionId.mockReturnValue(
      '/cc-agent/new?workingDir=%2Fremote%2Frepo&deviceName=Studio+Box',
    );
    mocks.getBootDeviceId.mockReturnValue('device-unlisted');
    render(<SecondaryWindowBootGate />);
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        replace: true,
        state: {
          workspacePrompt: 'generic',
          dialogueTargetRequest: expect.objectContaining({
            deviceId: 'device-unlisted',
            deviceName: 'Studio Box',
            preserveWorkspaceIfSameDevice: true,
            workingDir: '/remote/repo',
          }),
        },
      }),
    );

    cleanup();
    mocks.navigate.mockReset();
    mocks.getBootSessionId.mockReturnValue('/cc-agent/new?explicitNoProject=1');
    mocks.getBootDeviceId.mockReturnValue('device-remote');
    render(<SecondaryWindowBootGate />);
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        replace: true,
        state: {
          workspacePrompt: 'generic',
          dialogueTargetRequest: expect.objectContaining({
            deviceId: 'device-remote',
            deviceName: 'Remote Mac',
            preserveWorkspaceIfSameDevice: true,
            explicitNoProject: true,
          }),
        },
      }),
    );
    expect(mocks.getSessionFor).not.toHaveBeenCalled();
  });

  it.each([
    '/bots/mate',
    '/bots/groups/group-1',
    '/bots/groups/group-1?messageId=40000000-0000-4000-8000-000000000002&threadRootId=40000000-0000-4000-8000-000000000001',
    '/bots/remote/mac/mate',
  ])(
    'opens the sidebar companion or group conversation %s directly in the secondary window',
    async target => {
      mocks.getBootSessionId.mockReturnValue(target);
      mocks.getBootDeviceId.mockReturnValue(null);
      render(<SecondaryWindowBootGate />);
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(target, { replace: true }));
      expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
    },
  );

  it('reads remote Worker metadata before registering its host when the mirror has not hydrated', async () => {
    const workerSession = { id: 'worker-remote', orcaRole: 'worker' };
    mocks.getSessionFor.mockResolvedValue(workerSession);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/lead-remote?worker=worker-remote');

    render(<SecondaryWindowBootGate />);

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/lead-remote?worker=worker-remote', {
        replace: true,
      }),
    );
    expect(mocks.addSessionDetail).toHaveBeenCalledWith('device-remote', workerSession);
    expect(mocks.getSessionFor).toHaveBeenCalledWith('worker-remote', 'device-remote');
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('worker-remote', workerSession, { remote: true });
    expect(mocks.addSessionDetail.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.getSessionFor.mock.invocationCallOrder[0],
    );
    expect(mocks.getSessionFor.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.resolveSessionRoute.mock.invocationCallOrder[0],
    );
  });

  it('retains the message anchor through remote Worker routing and StrictMode effect replay', async () => {
    mocks.getBootMessageClientId.mockReturnValue('message/42');
    mocks.getSessionFor.mockResolvedValue({ id: 'worker-remote', orcaRole: 'worker' });
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/lead-remote?worker=worker-remote');
    render(
      <StrictMode>
        <SecondaryWindowBootGate />
      </StrictMode>,
    );
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
        '/cc-agent/lead-remote?worker=worker-remote',
        {
          replace: true,
          state: {
            searchJump: {
              kind: 'conversation-search',
              sessionId: 'worker-remote',
              messageId: 'message/42',
              messageIdKind: 'clientId',
              messageClientId: 'message/42',
            },
          },
        },
      ),
    );
  });

  it('waits in spare mode, subscribes before reporting renderer-ready, and emits presentation-ready even after unmount', async () => {
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/hot-task-1');

    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const onSecondaryWindowAssign = vi.fn((cb: (payload: SecondaryWindowAssignment) => void) => {
      assignHandler = cb;
      return () => {
        assignHandler = null;
      };
    });
    const notifySecondaryWindowRendererReady = vi.fn();
    const notifySecondaryWindowPresentationReady = vi.fn();
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign,
        notifySecondaryWindowRendererReady,
        notifySecondaryWindowPresentationReady,
      },
    };

    try {
      const view = render(<SecondaryWindowBootGate />);
      expect(onSecondaryWindowAssign).toHaveBeenCalledOnce();
      expect(notifySecondaryWindowRendererReady).toHaveBeenCalledOnce();
      expect(onSecondaryWindowAssign.mock.invocationCallOrder[0]).toBeLessThan(
        notifySecondaryWindowRendererReady.mock.invocationCallOrder[0]!,
      );
      expect(mocks.navigate).not.toHaveBeenCalled();

      act(() => {
        assignHandler?.({
          assignmentId: 7,
          sessionId: 'hot-task-1',
          deviceId: null,
          messageClientId: null,
        });
      });

      expect(mocks.syncActiveTurnsFromMain).toHaveBeenCalledOnce();
      expect(mocks.reloadMessages).toHaveBeenCalledExactlyOnceWith('hot-task-1');
      expect(mocks.reloadMessages.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.syncActiveTurnsFromMain.mock.invocationCallOrder[0]!,
      );
      expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledExactlyOnceWith({
        finalizeSessions: false,
      });
      expect(mocks.clearDesktopRemoteOutboxRuntimeState).toHaveBeenCalledOnce();
      expect(mocks.hydrateDesktopRemoteOutbox).toHaveBeenCalledOnce();
      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/hot-task-1', { replace: true }),
      );
      expect(mocks.reloadMessages).toHaveBeenCalledOnce();

      view.unmount();
      await waitFor(() =>
        expect(notifySecondaryWindowPresentationReady).toHaveBeenCalledExactlyOnceWith(7),
      );
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('reconciles authoritative remote messages on hot assignment after offline/reconnect without keeping stale pre-assignment state (#18224)', async () => {
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    setDataOwnerGeneration('owner-online', 2);
    const remoteRow = { id: 'remote-task-1', orcaRole: null };
    mocks.getSessionFor.mockResolvedValue(remoteRow);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/remote-task-1');

    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    try {
      render(<SecondaryWindowBootGate />);

      act(() => {
        assignHandler?.({
          assignmentId: 12,
          sessionId: 'remote-task-1',
          deviceId: 'device-remote',
          messageClientId: null,
        });
      });

      expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).toHaveBeenCalledExactlyOnceWith({
        finalizeSessions: false,
      });
      expect(mocks.clearDesktopRemoteOutboxRuntimeState).toHaveBeenCalledOnce();
      expect(mocks.hydrateDesktopRemoteOutbox).toHaveBeenCalledExactlyOnceWith('owner-online');
      expect(mocks.reloadMessages).not.toHaveBeenCalled();

      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/remote-task-1', { replace: true }),
      );

      expect(mocks.getSessionFor).toHaveBeenCalledExactlyOnceWith('remote-task-1', 'device-remote');
      expect(mocks.reloadMessages).toHaveBeenCalledExactlyOnceWith('remote-task-1', {
        allowCacheHydrate: true,
      });
      expect(mocks.getSessionFor.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.reloadMessages.mock.invocationCallOrder[0]!,
      );
      expect(mocks.reloadMessages.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.navigate.mock.invocationCallOrder[0]!,
      );
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('preserves offline mirror cache on hot assignment when the assigned remote device is currently disconnected', async () => {
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.isRemoteDeviceMarkedDisconnected.mockReturnValue(true);
    mocks.getVisibleMergedRemoteSessions.mockReturnValue([{ id: 'remote-offline-1', orcaRole: null }]);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/remote-offline-1');

    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    try {
      render(<SecondaryWindowBootGate />);
      act(() => {
        assignHandler?.({
          assignmentId: 13,
          sessionId: 'remote-offline-1',
          deviceId: 'device-remote',
          messageClientId: null,
        });
      });

      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/remote-offline-1', { replace: true }),
      );
      expect(mocks.reloadMessages).not.toHaveBeenCalled();
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('uses non-destructive cache-hydrating reload on hot assignment while a mirrored remote device is still connecting', async () => {
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.isRemoteDeviceMarkedDisconnected.mockReturnValue(false);
    mocks.getVisibleMergedRemoteSessions.mockReturnValue([
      { id: 'remote-connecting-worker', orcaRole: 'worker', deviceLinkConnectionStatus: 'connecting' },
      { id: 'remote-connecting-lead', orcaRole: 'lead', deviceLinkConnectionStatus: 'connecting' },
    ]);
    mocks.getSessionDeviceId.mockImplementation((sessionId?: string) =>
      sessionId === 'remote-connecting-lead' ? 'device-remote' : undefined,
    );
    mocks.resolveSessionRoute.mockResolvedValue(
      '/cc-agent/remote-connecting-lead?worker=remote-connecting-worker',
    );

    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    try {
      render(<SecondaryWindowBootGate />);
      act(() => {
        assignHandler?.({
          assignmentId: 15,
          sessionId: 'remote-connecting-worker',
          deviceId: 'device-remote',
          messageClientId: null,
        });
      });

      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith(
          '/cc-agent/remote-connecting-lead?worker=remote-connecting-worker',
          { replace: true },
        ),
      );
      expect(mocks.getSessionFor).not.toHaveBeenCalled();
      expect(mocks.reloadMessages.mock.calls).toEqual([
        ['remote-connecting-worker', { allowCacheHydrate: true }],
        ['remote-connecting-lead', { allowCacheHydrate: true }],
      ]);
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('does not trigger hot-assignment reload on cold secondary window opens or non-session targets', async () => {
    mocks.getBootSessionId.mockReturnValue('cold-local-task');
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/cold-local-task');

    render(<SecondaryWindowBootGate />);
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/cold-local-task', { replace: true }),
    );
    expect(mocks.reloadMessages).not.toHaveBeenCalled();
    expect(mocks.cancelRemoteOptimisticSendsForDataOwnerBoundary).not.toHaveBeenCalled();
    expect(mocks.clearDesktopRemoteOutboxRuntimeState).not.toHaveBeenCalled();

    cleanup();
    mocks.navigate.mockReset();
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    try {
      render(<SecondaryWindowBootGate />);
      act(() => {
        assignHandler?.({
          assignmentId: 14,
          sessionId: '/bots/mate',
          deviceId: null,
          messageClientId: null,
        });
      });
      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/bots/mate', { replace: true }),
      );
      expect(mocks.reloadMessages).not.toHaveBeenCalled();
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('reloads resolved Orca lead session on hot assignment while guarding unregistered remote lead origins', async () => {
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/local-lead?worker=local-worker');

    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    try {
      render(
        <StrictMode>
          <SecondaryWindowBootGate />
        </StrictMode>,
      );
      act(() => {
        assignHandler?.({
          assignmentId: 21,
          sessionId: 'local-worker',
          deviceId: null,
          messageClientId: null,
        });
      });

      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/local-lead?worker=local-worker', {
          replace: true,
        }),
      );
      expect(mocks.reloadMessages.mock.calls).toEqual([['local-worker'], ['local-lead']]);
      expect(mocks.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }

    cleanup();
    mocks.navigate.mockReset();
    mocks.reloadMessages.mockReset();
    mocks.syncActiveTurnsFromMain.mockReset();
    mocks.getSessionFor.mockReset().mockResolvedValue({ id: 'remote-worker', orcaRole: 'worker' });
    mocks.resolveSessionRoute.mockReset().mockResolvedValue('/cc-agent/remote-lead?worker=remote-worker');
    mocks.getSessionDeviceId.mockReset().mockReturnValue(undefined);
    mocks.waitingForAssignment = true;
    mocks.hotAssignment = null;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    assignHandler = null;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    try {
      render(<SecondaryWindowBootGate />);
      act(() => {
        assignHandler?.({
          assignmentId: 22,
          sessionId: 'remote-worker',
          deviceId: 'device-remote',
          messageClientId: null,
        });
      });

      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/remote-lead?worker=remote-worker', {
          replace: true,
        }),
      );
      expect(mocks.reloadMessages.mock.calls).toEqual([
        ['remote-worker', { allowCacheHydrate: true }],
      ]);
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });

  it('refreshes the device directory when a prewarmed window is hot-assigned after device-link pushes were skipped', async () => {
    mocks.waitingForAssignment = true;
    mocks.getBootSessionId.mockReturnValue(null);
    mocks.getBootDeviceId.mockReturnValue(null);
    mocks.resolveSessionRoute.mockResolvedValue('/cc-agent/hot-local-task');

    const offlinePeer = {
      deviceId: 'peer',
      name: 'Remote Mac',
      platform: 'darwin',
      appVersion: '1',
      online: false,
      busy: false,
      remoteControlEnabled: false,
      controlEnabled: true,
      isSelf: false,
      lastSeenAt: null,
    };
    const onlinePeer = {
      ...offlinePeer,
      online: true,
      remoteControlEnabled: true,
    };
    const listDevices = vi.fn()
      .mockResolvedValueOnce({ devices: [offlinePeer] })
      .mockResolvedValue({ devices: [onlinePeer] });
    const deviceLink = {
      listDevices,
      getState: vi.fn().mockResolvedValue({ linkStatus: 'online' }),
      onPresenceChanged: vi.fn(() => () => {}),
      onStatusChanged: vi.fn(() => () => {}),
      onControlTargetChanged: vi.fn(() => () => {}),
      onDeviceDirectoryInvalidated: vi.fn(() => () => {}),
    };
    let assignHandler: ((payload: SecondaryWindowAssignment) => void) | null = null;
    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      deviceLink,
      maker: {
        onSecondaryWindowAssign: (cb: (payload: SecondaryWindowAssignment) => void) => {
          assignHandler = cb;
          return () => {
            assignHandler = null;
          };
        },
        notifySecondaryWindowRendererReady: vi.fn(),
        notifySecondaryWindowPresentationReady: vi.fn(),
      },
    };

    function DeviceDirectoryProbe() {
      const devices = useDeviceLinkDeviceList();
      const peer = devices?.find((device) => device.deviceId === 'peer');
      return <div data-testid="peer-online">{String(peer?.online)}</div>;
    }

    try {
      render(
        <>
          <SecondaryWindowBootGate />
          <DeviceDirectoryProbe />
        </>,
      );
      await waitFor(() => expect(screen.getByTestId('peer-online').textContent).toBe('false'));
      expect(listDevices).toHaveBeenCalledTimes(1);

      act(() => {
        assignHandler?.({
          assignmentId: 31,
          sessionId: 'hot-local-task',
          deviceId: null,
          messageClientId: null,
        });
      });

      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/hot-local-task', { replace: true }),
      );
      await waitFor(() => expect(screen.getByTestId('peer-online').textContent).toBe('true'));
      expect(listDevices).toHaveBeenCalledTimes(2);
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });
});
