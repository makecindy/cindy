// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createHashRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '@cindy/maker-shared/device-link-contract';
import { clearSessionScroll, readSessionScroll, saveSessionScroll, sessionScrollKey } from '@/lib/sessionScrollStore';
import { beginQueueComposerEditSession, discardQueueComposerEditSession, getQueueComposerEdit } from '@/lib/queueComposerEditStore';
import { queueComposerEditDraftKey } from '@/lib/queueComposerEdit';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  getStickySessionDeviceId: vi.fn(),
  getByFilter: vi.fn(),
  getVisibleMergedRemoteSessions: vi.fn(),
  setStatus: vi.fn(),
  resolveStatusWriteTarget: vi.fn(),
  refreshSessions: vi.fn(),
  emitRefresh: vi.fn(),
  patchLocal: vi.fn(),
  beginStatusTransition: vi.fn(),
  beginStatusTransitionWhenReady: vi.fn(),
  completeStatusTransition: vi.fn(),
  rollbackStatusTransition: vi.fn(),
  closeSessionQuery: vi.fn(),
  getRunningSnapshot: vi.fn(),
  purgeSession: vi.fn(),
  releaseRemoteArchivedTombstone: vi.fn(),
  beginPendingStatus: vi.fn(),
  applyRemotePatch: vi.fn(),
  completePendingStatus: vi.fn(),
  rollbackPendingStatus: vi.fn(),
  isPendingStatusCurrent: vi.fn(),
  cleanupStagedChatAttachments: vi.fn(),
  cleanupSessionLayoutPrefs: vi.fn(),
  cleanupSessionImages: vi.fn(),
  scheduleDelete: vi.fn(),
  scheduleGet: vi.fn(),
  schedulePause: vi.fn(),
  scheduleResume: vi.fn(),
  deviceLinkInvoke: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: mocks.toastError, warning: mocks.toastWarning },
}));

vi.mock('@/lib/sessionService', () => ({
  setStatus: mocks.setStatus,
  resolveStatusWriteTarget: mocks.resolveStatusWriteTarget,
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: mocks.getRunningSnapshot,
    closeSessionQuery: mocks.closeSessionQuery,
    purgeSession: mocks.purgeSession,
    releaseRemoteArchivedTombstone: mocks.releaseRemoteArchivedTombstone,
  },
}));

vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: mocks.getStickySessionDeviceId,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    beginPendingStatus: mocks.beginPendingStatus,
    getVisibleMergedRemoteSessions: mocks.getVisibleMergedRemoteSessions,
    applyPatch: mocks.applyRemotePatch,
    completePendingStatus: mocks.completePendingStatus,
    rollbackPendingStatus: mocks.rollbackPendingStatus,
    isPendingStatusCurrent: mocks.isPendingStatusCurrent,
  },
}));

vi.mock('@/lib/sessionLayoutPrefs', () => ({
  cleanupSessionLayoutPrefs: mocks.cleanupSessionLayoutPrefs,
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitRefresh: mocks.emitRefresh,
}));

vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    beginStatusTransition: mocks.beginStatusTransition,
    getByFilter: mocks.getByFilter,
    beginStatusTransitionWhenReady: mocks.beginStatusTransitionWhenReady,
    completeStatusTransition: mocks.completeStatusTransition,
    rollbackStatusTransition: mocks.rollbackStatusTransition,
  },
}));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({
    refreshSessions: mocks.refreshSessions,
    patchLocal: mocks.patchLocal,
  }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    info: mocks.logInfo,
    warn: mocks.logWarn,
    error: mocks.logError,
  }),
}));

import { useSessionLifecycleActions } from '../useSessionLifecycleActions';
import { useProjectOrderHold } from '../useProjectOrderHold';
import type { MainListEntry } from '../../lib/mainListModel';
import { holdProjectOrderForArchive } from '../../lib/projectOrderHold';
import { beginOfflineArchiveReplayWrite, queueOfflineSessionArchive } from '@/features/device-link/offlineInboxIntentsStore';
import { undoQueuedOfflineArchive } from '../../lib/offlineSessionArchive';
import { isSessionRemovalRouteCurrent } from '../../lib/sessionRemovalNavigation';
import { clearRemoteSessionActivity, applyRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { discardDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { rememberCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import {
  checkGhostTaskAfterLeave,
  enableGhostCardTaskAutoArchive,
  isGhostCardTaskAutoArchivePending,
  setGhostCardTaskAutoArchiveArmed,
} from '@/cindy-brain/ghostCardTaskArchive';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setDataOwnerGeneration(null);
  mocks.navigate.mockReset();
  mocks.getStickySessionDeviceId.mockReset();
  mocks.getByFilter.mockReturnValue([]);
  mocks.getVisibleMergedRemoteSessions.mockReturnValue([]);
  window.history.replaceState(null, '', '#/cc-agent/session-1');
  mocks.getRunningSnapshot.mockReturnValue(new Map());
  clearRemoteSessionActivity();
  mocks.setStatus.mockImplementation(async (id: string, status: string) => ({
    id,
    status,
    title: `title-${id}`,
    updatedAt: '2026-08-27T00:00:00.000Z',
  }));
  mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'local' });
  mocks.beginStatusTransition.mockImplementation((sessionId: string) => ({
    sessionId,
    token: 1,
  }));
  mocks.beginStatusTransitionWhenReady.mockImplementation(
    async (sessionId: string, patch: unknown, apply?: (begin: () => unknown) => unknown) => {
      const begin = () => mocks.beginStatusTransition(sessionId, patch);
      return apply ? apply(begin) : begin();
    },
  );
  mocks.completeStatusTransition.mockReturnValue(true);
  mocks.beginPendingStatus.mockImplementation(
    (deviceId: string, sessionId: string, status: string) => ({ deviceId, sessionId, status }),
  );
  mocks.completePendingStatus.mockReturnValue(true);
  mocks.rollbackPendingStatus.mockReturnValue(true);
  mocks.isPendingStatusCurrent.mockReturnValue(true);
  mocks.rollbackStatusTransition.mockReturnValue(true);
  mocks.refreshSessions.mockResolvedValue([]);
  mocks.cleanupSessionImages.mockResolvedValue(undefined);
  mocks.cleanupStagedChatAttachments.mockResolvedValue(undefined);
  mocks.scheduleDelete.mockResolvedValue(undefined);
  mocks.deviceLinkInvoke.mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      cleanupSessionImages: mocks.cleanupSessionImages,
      cleanupStagedChatAttachments: mocks.cleanupStagedChatAttachments,
      maker: { schedule: {
        delete: mocks.scheduleDelete,
        get: mocks.scheduleGet,
        pause: mocks.schedulePause,
        resume: mocks.scheduleResume,
      } },
      deviceLink: { invoke: mocks.deviceLinkInvoke },
    },
  });
  discardDraft('session-1');
  mocks.cleanupStagedChatAttachments.mockClear();
});

it('preserves the newest Archive when it follows an in-flight offline Undo of the same task', async () => {
  const target = { kind: 'device-link', deviceId: 'device-1' } as const;
  const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));
  const finishReplay = beginOfflineArchiveReplayWrite(target.deviceId, 'session-1');
  let undo!: Promise<boolean>;
  let archive!: Promise<unknown>;
  await act(async () => {
    undo = undoQueuedOfflineArchive(target.deviceId, 'session-1', result.current.unarchiveSession);
    archive = result.current.runSessionAction('session-1', 'archive', {
      activeSessionId: null, statusWriteTarget: target,
    });
    await result.current.runSessionAction('session-1', 'archive', {
      activeSessionId: null, statusWriteTarget: { kind: 'device-link', deviceId: 'other-device' },
    });
  });
  expect(mocks.setStatus).toHaveBeenCalledExactlyOnceWith('session-1', 'archived', {
    kind: 'device-link', deviceId: 'other-device',
  });
  await act(async () => {
    finishReplay();
    await undo;
    await archive;
  });
  expect(mocks.setStatus).toHaveBeenNthCalledWith(2, 'session-1', 'active', target);
  expect(mocks.setStatus).toHaveBeenNthCalledWith(3, 'session-1', 'archived', target);
});

describe('explicit remote archive in the all-tasks view', () => {
  it('commits the new router view before the exact remote archive can dispatch', async () => {
    window.history.replaceState(null, '', '#/cc-agent/remote-session');
    mocks.getStickySessionDeviceId.mockReturnValue('remote-host');
    let archive: Promise<unknown> | undefined;
    function Conversation() {
      const { runSessionAction } = useSessionLifecycleActions({ includeArchived: 'all' });
      return <button type="button" onClick={() => {
        archive = runSessionAction('remote-session', 'archive', {
          activeSessionId: 'remote-session',
          statusWriteTarget: { kind: 'device-link', deviceId: 'remote-host' },
          prepareArchive: async () => true,
        });
      }}>Archive current remote task</button>;
    }
    const router = createHashRouter([
      { path: '/cc-agent/remote-session', element: <Conversation /> },
      { path: '/cc-agent/new', element: <div>New task</div> },
    ]);
    mocks.navigate.mockImplementationOnce((to, options) => router.navigate(to, options));
    let viewBeforeHostWrite = '';
    mocks.setStatus.mockImplementationOnce(async (id, status) => {
      viewBeforeHostWrite = screen.queryByText('New task') ? 'new' : 'original';
      return { id, status };
    });
    const view = render(<RouterProvider router={router} />);
    vi.stubGlobal('AbortController', transferableAbortController().constructor);
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Archive current remote task' }));
        await archive;
      });
      expect(viewBeforeHostWrite).toBe('new');
      expect(screen.queryByRole('button', { name: 'Archive current remote task' })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      view.unmount();
      router.dispose();
    }
  });

  it.each([
    { route: 'remote-session', currentDevice: 'remote-host', confirm: true, leaves: true, writes: true },
    { route: 'remote-session', currentDevice: 'remote-host', confirm: false, leaves: false, writes: false },
    { route: 'remote-session', currentDevice: 'other-host', confirm: true, leaves: false, writes: true },
    { route: 'remote-session', currentDevice: undefined, confirm: true, leaves: false, writes: true },
    { route: 'other-session', currentDevice: 'remote-host', confirm: true, leaves: false, writes: true },
    { route: 'files/remote-session?device=other-host', currentDevice: 'remote-host', confirm: true, leaves: false, writes: true },
    { route: 'files/remote-session?device=remote-host', currentDevice: 'other-host', confirm: true, leaves: true, writes: true },
    { route: 'files/remote-session', currentDevice: 'remote-host', confirm: true, leaves: false, writes: true },
    { route: 'remote-session?device=local', currentDevice: 'remote-host', confirm: true, leaves: false, writes: true },
  ])('exits only an accepted archive of the exact remote conversation ($route, $currentDevice, $confirm)', async ({
    route, currentDevice, confirm, leaves, writes,
  }) => {
    window.history.replaceState(null, '', '#/cc-agent/' + route);
    mocks.getStickySessionDeviceId.mockReturnValue(currentDevice);
    mocks.getByFilter.mockReturnValue([{ id: 'remote-session' }]);
    mocks.getVisibleMergedRemoteSessions.mockReturnValue([
      { id: 'remote-session', deviceLinkDeviceId: 'remote-host' },
      { id: 'remote-session', deviceLinkDeviceId: 'other-host' },
    ]);
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));
    const target = { kind: 'device-link', deviceId: 'remote-host' } as const;
    const prepareArchive = vi.fn(async () => confirm);
    await act(async () => {
      await result.current.runSessionAction('remote-session', 'archive', {
        activeSessionId: 'remote-session', statusWriteTarget: target, prepareArchive,
      });
    });
    expect(mocks.navigate).toHaveBeenCalledTimes(leaves ? 1 : 0);
    if (writes) expect(mocks.setStatus).toHaveBeenCalledExactlyOnceWith('remote-session', 'archived', target);
    else expect(mocks.setStatus).not.toHaveBeenCalled();
    if (leaves) {
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', expect.anything());
      expect(prepareArchive.mock.invocationCallOrder[0]).toBeLessThan(mocks.navigate.mock.invocationCallOrder[0]);
      expect(mocks.navigate.mock.invocationCallOrder[0]).toBeLessThan(mocks.setStatus.mock.invocationCallOrder[0]);
    }
    expect(mocks.purgeSession).not.toHaveBeenCalled();
  });
});

describe('explicit local archive in the all-tasks view', () => {
  it.each([
    { route: 'session-1', remoteDevice: undefined, leaves: true },
    { route: 'another-session', remoteDevice: undefined, leaves: false },
    { route: 'session-1', remoteDevice: 'same-id-remote', leaves: false },
  ])('keeps navigation scoped to the exact archived task ($route, $remoteDevice)', async ({ route, remoteDevice, leaves }) => {
    window.history.replaceState(null, '', `#/cc-agent/${route}`);
    mocks.getStickySessionDeviceId.mockReturnValue(remoteDevice);
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'session-1', statusWriteTarget: { kind: 'local' },
      });
    });
    expect(mocks.navigate).toHaveBeenCalledTimes(leaves ? 1 : 0);
    expect(mocks.purgeSession).toHaveBeenCalledTimes(remoteDevice ? 0 : 1);
    if (leaves) {
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', expect.anything());
      expect(mocks.navigate.mock.invocationCallOrder[0]).toBeLessThan(mocks.purgeSession.mock.invocationCallOrder[0]);
    }
  });
});

describe('unsent composer draft across archive / restore / delete', () => {
  const stagedPath = 'C:/cache/chat-attachments/report.bin';
  const saveUnsentDraft = () =>
    saveDraft('session-1', {
      text: plainTextToTiptapDoc('long unsent message'),
      attachments: [{
        id: 'att-1', name: 'report.pdf', path: stagedPath, ext: 'pdf', size: 10,
        category: 'pdf', mimeType: 'application/pdf',
      }],
    });

  it('keeps text and staged attachment through archive and restore', async () => {
    saveUnsentDraft();
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: 'session-1' });
      await result.current.unarchiveSession('session-1');
    });

    expect(getDraft('session-1')?.text).toEqual(plainTextToTiptapDoc('long unsent message'));
    expect(getDraft('session-1')?.attachments.map((file) => file.path)).toEqual([stagedPath]);
    expect(mocks.cleanupStagedChatAttachments).not.toHaveBeenCalled();
  });

  it('still discards the draft and its staged copy on delete', async () => {
    saveUnsentDraft();
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction('session-1', 'delete', { activeSessionId: null });
    });

    expect(getDraft('session-1')).toBeUndefined();
    expect(mocks.cleanupStagedChatAttachments).toHaveBeenCalledWith([stagedPath]);
  });
});

describe('archive uses current state after asynchronous checks', () => {
  it.each(['confirm', 'discard', 'cancel', 'fail', 'superseded', 'running'] as const)(
    'updates the remote list during preflight and handles %s', async (outcome) => {
      mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'device-1' });
      let resolve!: (confirmed: boolean | 'discard') => void;
      let reject!: (error: Error) => void;
      const preparation = new Promise<boolean | 'discard'>((done, fail) => { resolve = done; reject = fail; });
      const { result } = renderHook(() => useSessionLifecycleActions());
      let action!: Promise<unknown>;
      await act(async () => {
        action = result.current.runSessionAction('session-1', 'archive', {
          activeSessionId: 'session-1', prepareArchive: () => preparation,
        });
      });
      expect(mocks.beginPendingStatus).toHaveBeenCalledWith('device-1', 'session-1', 'archived');
      expect(mocks.setStatus).not.toHaveBeenCalled();
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(mocks.purgeSession).not.toHaveBeenCalled();
      await act(async () => {
        if (outcome === 'superseded') mocks.isPendingStatusCurrent.mockReturnValue(false);
        if (outcome === 'running') mocks.getRunningSnapshot.mockReturnValue(new Map([['session-1', { isRunning: true }]]));
        if (outcome === 'fail') reject(new Error('preflight failed'));
        else resolve(outcome === 'discard' ? 'discard' : outcome !== 'cancel');
        await action;
      });
      if (outcome === 'confirm' || outcome === 'discard') {
        expect(mocks.setStatus).toHaveBeenCalledExactlyOnceWith(
          'session-1', 'archived', { kind: 'device-link', deviceId: 'device-1' },
          ...(outcome === 'discard' ? [true] : []),
        );
        expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
          state: { workspacePrompt: 'generic' },
          flushSync: true,
        });
        expect(mocks.completePendingStatus).toHaveBeenCalledOnce();
      } else {
        expect(mocks.setStatus).not.toHaveBeenCalled();
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(mocks.purgeSession).not.toHaveBeenCalled();
        expect(mocks.rollbackPendingStatus).toHaveBeenCalledTimes(outcome === 'superseded' ? 0 : 1);
      }
    },
  );
  it('shares a live running guard with callers before they close sharing', () => {
    const { result } = renderHook(() => useSessionLifecycleActions());
    const guard = result.current.archiveBlockedByRunning;
    expect(guard('session-1', 'device-1')).toBe(false);
    mocks.getRunningSnapshot.mockReturnValue(new Map([['session-1', { isRunning: true }]]));
    expect(guard('session-1')).toBe(true);
    mocks.getRunningSnapshot.mockReturnValue(new Map());
    applyRemoteSessionActivity('device-1', { sessionId: 'session-1', phase: 'needs-interaction' });
    expect(guard('session-1', 'device-1')).toBe(true);
    expect(guard('session-1', 'other-device')).toBe(false);
    clearRemoteSessionActivity();
    expect(guard('session-1', 'device-1')).toBe(false);
  });
  it.each(['local', 'device-link'] as const)('does not interrupt a newly running %s task', async (kind) => {
    let finishTarget!: (target: unknown) => void;
    mocks.resolveStatusWriteTarget.mockImplementationOnce(() => new Promise((resolve) => {
      finishTarget = resolve;
    }));
    const { result } = renderHook(() => useSessionLifecycleActions());
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = result.current.runSessionAction('session-1', 'archive', { activeSessionId: 'session-1' });
    });
    mocks.getRunningSnapshot.mockReturnValue(new Map([['session-1', { isRunning: true }]]));
    await act(async () => {
      finishTarget({ kind, deviceId: 'device-1' });
      await pending;
    });
    expect(mocks.toastWarning).toHaveBeenCalledWith('ccAgent.sidebar.archiveBlocked.running');
    expect(mocks.beginStatusTransition).not.toHaveBeenCalled();
    expect(mocks.beginPendingStatus).not.toHaveBeenCalled();
    expect(mocks.closeSessionQuery).not.toHaveBeenCalled();
    expect(mocks.setStatus).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each(['running', 'needs-interaction'])('also blocks a remote %s activity without a local chat mirror', async (phase) => {
    mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'device-1' });
    applyRemoteSessionActivity('device-1', { sessionId: 'session-1', phase });
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: 'session-1' });
    });
    expect(mocks.toastWarning).toHaveBeenCalledWith('ccAgent.sidebar.archiveBlocked.running');
    expect(mocks.closeSessionQuery).not.toHaveBeenCalled();
    expect(mocks.setStatus).not.toHaveBeenCalled();
    expect(mocks.beginPendingStatus).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('rechecks running state after waiting for a previous local status transition', async () => {
    mocks.beginStatusTransitionWhenReady.mockImplementationOnce(async (_id, _patch, apply) => {
      mocks.getRunningSnapshot.mockReturnValue(new Map([['session-1', { isRunning: true }]]));
      return apply(() => mocks.beginStatusTransition('session-1'));
    });
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: 'session-1' });
    });
    expect(mocks.beginStatusTransition).not.toHaveBeenCalled();
    expect(mocks.closeSessionQuery).not.toHaveBeenCalled();
    expect(mocks.setStatus).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each(['active', 'all'] as const)('keeps the new route when the old view unmounts before archive (%s)', async (includeArchived) => {
    mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'device-1' });
    const { result, unmount } = renderHook(() => useSessionLifecycleActions({ includeArchived }));
    const runSessionAction = result.current.runSessionAction;
    unmount();
    window.history.replaceState(null, '', '#/cc-agent/other-session');
    await act(async () => {
      await runSessionAction('session-1', 'archive', { activeSessionId: 'session-1' });
    });
    expect(mocks.setStatus).toHaveBeenCalledWith('session-1', 'archived', expect.anything());
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('archives and restores on the explicit row device when the ID lookup points elsewhere', async () => {
    mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'other' });
    const { result } = renderHook(() => useSessionLifecycleActions());
    const target = { kind: 'device-link', deviceId: 'selected' } as const;
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: null, statusWriteTarget: target });
      await result.current.unarchiveSession('session-1', target);
    });
    expect(mocks.setStatus).toHaveBeenNthCalledWith(1, 'session-1', 'archived', target);
    expect(mocks.setStatus).toHaveBeenNthCalledWith(2, 'session-1', 'active', target);
    expect(mocks.beginPendingStatus).toHaveBeenNthCalledWith(1, 'selected', 'session-1', 'archived');
    expect(mocks.beginPendingStatus).toHaveBeenNthCalledWith(2, 'selected', 'session-1', 'active');
    expect(mocks.closeSessionQuery).toHaveBeenCalledWith('session-1', 'selected', { onlyIfIdle: true });
    expect(mocks.purgeSession).not.toHaveBeenCalled();
  });

  it('closes archived sessions only after setStatus resolves and with onlyIfIdle', async () => {
    let resolveStatus!: (value: unknown) => void;
    mocks.setStatus.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStatus = resolve;
    }));
    const { result } = renderHook(() => useSessionLifecycleActions());
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = result.current.runSessionAction('session-1', 'archive', { activeSessionId: null });
    });
    expect(mocks.setStatus).toHaveBeenCalledWith('session-1', 'archived', expect.anything());
    expect(mocks.closeSessionQuery).not.toHaveBeenCalled();
    await act(async () => {
      resolveStatus({ id: 'session-1', status: 'archived', pinnedAt: null });
      await pending;
    });
    expect(mocks.closeSessionQuery).toHaveBeenCalledExactlyOnceWith('session-1', undefined, { onlyIfIdle: true });
  });

  it('does not close the session runtime when archive status write is rejected', async () => {
    mocks.setStatus.mockRejectedValueOnce(new Error('TASK_RUNNING'));
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: null });
    });
    expect(mocks.closeSessionQuery).not.toHaveBeenCalled();
    expect(mocks.rollbackStatusTransition).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.archiveFailed');
  });

  it('warns with archiveBlocked.running when the host refuses archive due to active background work', async () => {
    mocks.setStatus.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'local-db:sessions:patch-meta': Error: [PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`),
    );
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: null });
    });
    expect(mocks.closeSessionQuery).not.toHaveBeenCalled();
    expect(mocks.rollbackStatusTransition).toHaveBeenCalledTimes(1);
    expect(mocks.toastWarning).toHaveBeenCalledWith('ccAgent.sidebar.archiveBlocked.running');
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it.each(['archive', 'delete'] as const)('only clears the selected device bookmark on remote %s', async (action) => {
    const sessionId = `session-device-scroll-${action}`;
    const target = { kind: 'device-link', deviceId: 'selected' } as const;
    const selected = sessionScrollKey(sessionId, target.deviceId);
    const other = sessionScrollKey(sessionId, 'other');
    const bookmark = { windowAnchorKey: null, viewportTopKey: 'history', offset: 40, isNearBottom: false };
    for (const key of [sessionId, selected, other]) saveSessionScroll(key, bookmark);
    const { result } = renderHook(() => useSessionLifecycleActions());
    try {
      await act(async () => {
        expect(await result.current.runSessionAction(sessionId, action, {
          activeSessionId: null, statusWriteTarget: target,
        })).toBe(true);
      });
      expect(readSessionScroll(selected)).toBeUndefined();
      expect(readSessionScroll(sessionId)).toEqual(bookmark);
      expect(readSessionScroll(other)).toEqual(bookmark);
    } finally {
      for (const key of [sessionId, selected, other]) clearSessionScroll(key);
    }
  });

  it('keeps a route changed while resolving the status write target', async () => {
    mocks.resolveStatusWriteTarget.mockImplementationOnce(async () => {
      window.history.replaceState(null, '', '#/settings');
      return { kind: 'device-link', deviceId: 'device-1' };
    });
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: 'session-1' });
    });
    expect(mocks.setStatus).toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each([
    '/cc-agent/session-1',
    '/cc-agent/files/session-1?path=src',
    '/cc-agent/orca/session-1',
    '/bots/bot/session/session-1',
    '/bots/bot/history/session-1',
  ])('recognizes the currently viewed task at %s', (route) => {
    window.history.replaceState(null, '', '#' + route);
    expect(isSessionRemovalRouteCurrent('session-1')).toBe(true);
    expect(isSessionRemovalRouteCurrent('other-session')).toBe(false);
  });
});

describe('useSessionLifecycleActions archive optimistic ordering', () => {
  it('drops the row before navigating away when the row leaves the list', async () => {
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'session-1',
      });
    });

    expect(mocks.beginStatusTransition).toHaveBeenCalledWith('session-1', {
      status: 'archived',
      pinnedAt: null,
      archivedAt: expect.any(String),
    });
    expect(mocks.beginStatusTransition.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0],
    );
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: { workspacePrompt: 'generic' },
      flushSync: true,
    });
    expect(mocks.completeStatusTransition).toHaveBeenCalledWith(
      { sessionId: 'session-1', token: 1 },
      expect.objectContaining({ id: 'session-1', status: 'archived' }),
    );
    expect(mocks.emitRefresh).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledWith(
      'archive timing',
      expect.objectContaining({
        event: 'renderer.session.archive.timing',
        outcome: 'success',
        sessionId: 'session-1',
        deviceLink: false,
        preWriteMs: expect.any(Number),
        writeMs: expect.any(Number),
        convergeMs: expect.any(Number),
        cleanupMs: expect.any(Number),
        totalMs: expect.any(Number),
      }),
    );
  });

  function mountAllBucket(sessionId: string, deviceLinkDeviceId?: string) {
    const entries = [
      { kind: 'project', project: { projectKey: 'a', sessions: [{ id: sessionId, deviceLinkDeviceId }] } },
      { kind: 'project', project: { projectKey: 'b', sessions: [{ id: 'other' }] } },
    ] as MainListEntry[];
    const { result } = renderHook(() => ({
      keys: useProjectOrderHold(entries, 'activity', key => key, [], sessionId, deviceLinkDeviceId),
      ...useSessionLifecycleActions({ includeArchived: 'all' }),
    }));
    mocks.navigate.mockImplementationOnce(() => {
      expect(result.current.keys).toEqual(['a', 'b']);
    });
    return result;
  }

  it.each(['queued', 'replayed'])('releases the matching order hold after undoing a %s offline archive', async state => {
    const result = mountAllBucket('session-1', 'device-1');
    act(() => { holdProjectOrderForArchive('device-1:session-1'); });
    await act(async () => {
      await result.current.unarchiveSession('session-1', { kind: 'device-link', deviceId: 'device-2' });
    });
    expect(result.current.keys).toEqual(['a', 'b']);
    await act(async () => {
      if (state === 'queued') await queueOfflineSessionArchive('device-1', 'session-1', {});
      const finish = state === 'replayed' ? beginOfflineArchiveReplayWrite('device-1', 'session-1') : undefined;
      const undo = undoQueuedOfflineArchive('device-1', 'session-1', result.current.unarchiveSession);
      finish?.();
      expect(await undo).toBe(true);
    });
    expect(result.current.keys).toBeUndefined();
  });

  it('captures order before navigating and then archives the visible row in the all bucket', async () => {
    const result = mountAllBucket('session-1');

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'session-1',
      });
    });

    expect(mocks.navigate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.beginStatusTransition.mock.invocationCallOrder[0],
    );
  });

  it.each(['active', 'all'] as const)(
    'restores the last created task workspace when archiving the active local task in the %s bucket',
    async (includeArchived) => {
      mocks.getByFilter.mockReturnValue([
        { id: 'session-1', workspaceKind: 'project', workingDir: '/workspace/proj-alpha' },
      ]);
      setDataOwnerGeneration('owner-local');
      rememberCreatedTaskWorkspace('owner-local', {
        deviceId: null,
        deviceName: null,
        remoteHostId: null,
        workingDir: '/workspace/proj-beta',
      });
      const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived }));

      await act(async () => {
        await result.current.runSessionAction('session-1', 'archive', {
          activeSessionId: 'session-1',
        });
      });

      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        state: { workspacePrompt: 'generic', restoreLastCreatedWorkspace: true },
        flushSync: true,
      });
    },
  );

  it.each([true, false])('captures the sidebar before the local archive and only retains it on success: %s', async success => {
    const entries = [
      { kind: 'project', project: { projectKey: 'a', sessions: [{ id: 'session-1' }] } },
      { kind: 'project', project: { projectKey: 'b', sessions: [{ id: 'other' }] } },
    ] as MainListEntry[];
    const { result } = renderHook(() => ({
      keys: useProjectOrderHold(entries, 'activity', key => key, []),
      ...useSessionLifecycleActions(),
    }));
    let keysAtWrite: string[] | undefined;
    mocks.setStatus.mockImplementationOnce(async () => {
      keysAtWrite = result.current.keys;
      if (!success) throw new Error('archive failed');
      return { id: 'session-1', status: 'archived' };
    });
    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: null });
    });
    expect(keysAtWrite).toEqual(['a', 'b']);
    expect(result.current.keys).toEqual(success ? ['a', 'b'] : undefined);
  });

  it('does not navigate when archiving a session that is not the active one', async () => {
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'other-session',
      });
    });

    expect(mocks.beginStatusTransition).toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('patches optimistically before the status write, and rolls back when it fails', async () => {
    mocks.setStatus.mockRejectedValueOnce(new Error('write failed'));
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: null,
      });
    });

    expect(mocks.beginStatusTransition).toHaveBeenCalledWith('session-1', {
      status: 'archived',
      pinnedAt: null,
      archivedAt: expect.any(String),
    });
    expect(mocks.beginStatusTransition.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setStatus.mock.invocationCallOrder[0],
    );
    expect(mocks.rollbackStatusTransition).toHaveBeenCalledWith({
      sessionId: 'session-1',
      token: 1,
    });
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.archiveFailed');
    expect(mocks.purgeSession).not.toHaveBeenCalled();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      'archive timing',
      expect.objectContaining({
        event: 'renderer.session.archive.timing',
        outcome: 'failed',
        sessionId: 'session-1',
        deviceLink: false,
        preWriteMs: expect.any(Number),
        writeMs: expect.any(Number),
        totalMs: expect.any(Number),
      }),
    );
  });

  it('does not turn consecutive archives into global or current-bucket refreshes', async () => {
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', { activeSessionId: null });
      await result.current.runSessionAction('session-2', 'archive', { activeSessionId: null });
      await result.current.runSessionAction('session-3', 'archive', { activeSessionId: null });
    });

    expect(mocks.setStatus).toHaveBeenCalledTimes(3);
    expect(mocks.beginStatusTransition).toHaveBeenCalledTimes(3);
    expect(mocks.completeStatusTransition).toHaveBeenCalledTimes(3);
    expect(mocks.emitRefresh).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
  });

  it('uses the serialized begin before starting the archive write', async () => {
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'all' }),
    );

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: null,
      });
    });

    expect(mocks.beginStatusTransitionWhenReady).toHaveBeenCalledWith(
      'session-1',
      { status: 'archived', pinnedAt: null, archivedAt: expect.any(String) },
      expect.any(Function),
    );
    expect(mocks.beginStatusTransition.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setStatus.mock.invocationCallOrder[0],
    );
  });

  it('converges a disabled remote-id collision through the local status buckets', async () => {
    mocks.resolveStatusWriteTarget.mockResolvedValueOnce({ kind: 'local' });
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('copied-local-session', 'archive', {
        activeSessionId: null,
      });
    });

    expect(mocks.setStatus).toHaveBeenCalledWith('copied-local-session', 'archived', {
      kind: 'local',
    });
    expect(mocks.beginStatusTransition).toHaveBeenCalledWith('copied-local-session', {
      status: 'archived',
      pinnedAt: null,
      archivedAt: expect.any(String),
    });
    expect(mocks.completeStatusTransition).toHaveBeenCalledWith(
      { sessionId: 'copied-local-session', token: 1 },
      expect.objectContaining({ id: 'copied-local-session', status: 'archived' }),
    );
  });

  it('hides a device-link row through the remote overlay before the write and completes it', async () => {
    window.history.replaceState(null, '', '#/cc-agent/remote-session');
    mocks.resolveStatusWriteTarget.mockResolvedValueOnce({
      kind: 'device-link',
      deviceId: 'device-1',
    });
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('remote-session', 'archive', {
        activeSessionId: 'remote-session',
      });
    });

    const token = { deviceId: 'device-1', sessionId: 'remote-session', status: 'archived' };
    expect(mocks.beginPendingStatus).toHaveBeenCalledWith('device-1', 'remote-session', 'archived');
    expect(mocks.beginPendingStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0],
    );
    expect(mocks.beginPendingStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setStatus.mock.invocationCallOrder[0],
    );
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: { workspacePrompt: 'generic' },
      flushSync: true,
    });
    expect(mocks.setStatus).toHaveBeenCalledWith('remote-session', 'archived', {
      kind: 'device-link',
      deviceId: 'device-1',
    });
    expect(mocks.completePendingStatus).toHaveBeenCalledWith(
      token,
      expect.objectContaining({ id: 'remote-session', status: 'archived' }),
    );
    expect(mocks.beginStatusTransition).not.toHaveBeenCalled();
    expect(mocks.patchLocal).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledWith(
      'archive timing',
      expect.objectContaining({ outcome: 'success', deviceLink: true }),
    );
  });

  it('sends an unarchive only after the in-flight remote archive of the same task settles', async () => {
    const target = { kind: 'device-link', deviceId: 'device-1' };
    mocks.resolveStatusWriteTarget.mockResolvedValue(target);
    let releaseArchive!: () => void;
    mocks.setStatus.mockImplementationOnce(
      (id: string, status: string) =>
        new Promise((resolve) => {
          releaseArchive = () => resolve({ id, status, title: id });
        }),
    );
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));

    let archiving!: Promise<unknown>;
    let unarchiving!: Promise<void>;
    await act(async () => {
      archiving = result.current.runSessionAction('remote-session', 'archive', {
        activeSessionId: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      unarchiving = result.current.unarchiveSession('remote-session');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.beginPendingStatus).toHaveBeenCalledWith('device-1', 'remote-session', 'active');
    expect(mocks.setStatus.mock.calls.map((call) => call[1])).toEqual(['archived']);

    await act(async () => {
      releaseArchive();
      await archiving;
      await unarchiving;
    });
    expect(mocks.setStatus.mock.calls.map((call) => call[1])).toEqual(['archived', 'active']);
  });

  it('rolls the device-link overlay back and reports when the remote write fails', async () => {
    mocks.resolveStatusWriteTarget.mockResolvedValueOnce({
      kind: 'device-link',
      deviceId: 'device-1',
    });
    mocks.setStatus.mockRejectedValueOnce(new Error('tunnel down'));
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'active' }),
    );

    await act(async () => {
      await result.current.runSessionAction('remote-session', 'archive', {
        activeSessionId: null,
      });
    });

    expect(mocks.rollbackPendingStatus).toHaveBeenCalledWith({
      deviceId: 'device-1',
      sessionId: 'remote-session',
      status: 'archived',
    });
    expect(mocks.completePendingStatus).not.toHaveBeenCalled();
    expect(mocks.purgeSession).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.archiveFailed');
    expect(mocks.logWarn).toHaveBeenCalledWith(
      'archive timing',
      expect.objectContaining({ outcome: 'failed', deviceLink: true }),
    );
  });

  it('navigates before moving an archived remote row in the all bucket', async () => {
    window.history.replaceState(null, '', '#/cc-agent/remote-session');
    mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'device-1' });
    const result = mountAllBucket('remote-session', 'device-1');
    await act(async () => {
      await result.current.runSessionAction('remote-session', 'archive', {
        activeSessionId: 'remote-session',
      });
    });
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.beginPendingStatus).toHaveBeenCalledTimes(1);
    expect(mocks.navigate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.beginPendingStatus.mock.invocationCallOrder[0],
    );
  });

  it('uses the local status bucket when a copied remote task resolves to a local row', async () => {
    mocks.resolveStatusWriteTarget.mockResolvedValueOnce({ kind: 'local' });
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'active' }));
    await act(async () => {
      await result.current.runSessionAction('copied', 'archive', { activeSessionId: null });
    });
    expect(mocks.beginStatusTransition).toHaveBeenCalledWith('copied', {
      status: 'archived', pinnedAt: null, archivedAt: expect.any(String),
    });
    expect(mocks.beginPendingStatus).not.toHaveBeenCalled();
    expect(mocks.completePendingStatus).not.toHaveBeenCalled();
  });

});

describe('useSessionLifecycleActions delete cache invalidation', () => {
  it('marks the new-task redirect as generic after deleting the last visible task', async () => {
    window.history.replaceState(null, '', '#/cc-agent/session-1');
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'active' }));

    await act(async () => {
      await result.current.runSessionAction('session-1', 'delete', {
        activeSessionId: 'session-1',
        deleteRedirectRoute: '/cc-agent/new',
      });
    });

    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: { workspacePrompt: 'generic' },
    });
  });

  it('patches every loaded status bucket only after the delete write succeeds', async () => {
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));

    await act(async () => {
      await result.current.runSessionAction('session-1', 'delete', { activeSessionId: null });
    });

    expect(mocks.setStatus).toHaveBeenCalledWith('session-1', 'deleted', { kind: 'local' });
    expect(mocks.patchLocal).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ id: 'session-1', status: 'deleted' }),
    );
    expect(mocks.setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.patchLocal.mock.invocationCallOrder[0],
    );
    expect(mocks.emitRefresh).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
  });

  it('keeps cached sessions unchanged when the delete write fails', async () => {
    mocks.setStatus.mockRejectedValueOnce(new Error('write failed'));
    const { result } = renderHook(() => useSessionLifecycleActions({ includeArchived: 'all' }));

    await act(async () => {
      await result.current.runSessionAction('session-1', 'delete', { activeSessionId: null });
    });

    expect(mocks.patchLocal).not.toHaveBeenCalled();
    expect(mocks.emitRefresh).not.toHaveBeenCalled();
    expect(mocks.purgeSession).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.deleteFailed');
  });
});

describe('useSessionLifecycleActions unarchive convergence', () => {
  it('uses the serialized begin before starting the restore write', async () => {
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'archived' }),
    );

    await act(async () => {
      await result.current.unarchiveSession('session-1');
    });

    expect(mocks.beginStatusTransitionWhenReady).toHaveBeenCalledWith('session-1', {
      status: 'active',
      archivedAt: null,
    });
    expect(mocks.beginStatusTransition.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setStatus.mock.invocationCallOrder[0],
    );
  });

  it('stops a queued restore when the session store resets', async () => {
    mocks.beginStatusTransitionWhenReady.mockResolvedValueOnce(null);
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'archived' }),
    );

    await act(async () => {
      await result.current.unarchiveSession('session-1');
    });

    expect(mocks.beginStatusTransition).not.toHaveBeenCalled();
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it('uses a serialized local transition and the persisted row without refreshing', async () => {
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'archived' }),
    );

    await act(async () => {
      await result.current.unarchiveSession('session-1');
    });

    expect(mocks.beginStatusTransition).toHaveBeenCalledWith('session-1', {
      status: 'active',
      archivedAt: null,
    });
    expect(mocks.beginStatusTransition.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setStatus.mock.invocationCallOrder[0],
    );
    expect(mocks.completeStatusTransition).toHaveBeenCalledWith(
      { sessionId: 'session-1', token: 1 },
      expect.objectContaining({ id: 'session-1', status: 'active' }),
    );
    expect(mocks.emitRefresh).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
  });

  it('rolls back every loaded local bucket when the restore write fails', async () => {
    mocks.setStatus.mockRejectedValueOnce(new Error('write failed'));
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'archived' }),
    );

    await act(async () => {
      await result.current.unarchiveSession('session-1');
    });

    expect(mocks.rollbackStatusTransition).toHaveBeenCalledWith({
      sessionId: 'session-1',
      token: 1,
    });
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.unarchiveFailed');
  });

  it('clears the old archive cycle on restore and accepts a later merge without a mounted card', async () => {
    const id = 'session-unarchive-cancel';
    const disable = enableGhostCardTaskAutoArchive(id);
    try {
      setGhostCardTaskAutoArchiveArmed(id, 'card-1', true);
      expect(isGhostCardTaskAutoArchivePending(id)).toBe(true);

      mocks.setStatus.mockRejectedValueOnce(new Error('write failed'));
      const { result } = renderHook(() =>
        useSessionLifecycleActions({ includeArchived: 'archived' }),
      );
      await act(async () => {
        await result.current.unarchiveSession(id);
      });
      expect(isGhostCardTaskAutoArchivePending(id)).toBe(true);

      await act(async () => {
        await result.current.unarchiveSession(id);
      });
      expect(isGhostCardTaskAutoArchivePending(id)).toBe(false);
    } finally {
      disable();
    }
    const leave = enableGhostCardTaskAutoArchive(id);
    const observed = vi.fn();
    checkGhostTaskAfterLeave(id, {
      continuedWithoutCard: leave(),
      isOwnerCurrent: () => true,
      read: async () => ({ status: 'ready' }),
    }, async (_current, read) => { observed(await read()); });
    await waitFor(() => expect(observed).toHaveBeenCalledWith('ready'));
  });

  it('restores a device-link row optimistically and releases the archived tombstone', async () => {
    mocks.resolveStatusWriteTarget.mockResolvedValueOnce({
      kind: 'device-link',
      deviceId: 'device-1',
    });
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'archived' }),
    );

    await act(async () => {
      await result.current.unarchiveSession('remote-session');
    });

    const token = { deviceId: 'device-1', sessionId: 'remote-session', status: 'active' };
    expect(mocks.beginPendingStatus).toHaveBeenCalledWith('device-1', 'remote-session', 'active');
    expect(mocks.beginPendingStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setStatus.mock.invocationCallOrder[0],
    );
    expect(mocks.releaseRemoteArchivedTombstone).toHaveBeenCalledWith(
      'remote-session',
      'device-1',
    );
    expect(mocks.completePendingStatus).toHaveBeenCalledWith(
      token,
      expect.objectContaining({ id: 'remote-session', status: 'active' }),
    );
    expect(mocks.beginStatusTransition).not.toHaveBeenCalled();
    expect(mocks.patchLocal).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
  });

  it('rolls a failed device-link restore back without releasing the tombstone', async () => {
    mocks.resolveStatusWriteTarget.mockResolvedValueOnce({
      kind: 'device-link',
      deviceId: 'device-1',
    });
    mocks.setStatus.mockRejectedValueOnce(new Error('tunnel down'));
    const { result } = renderHook(() =>
      useSessionLifecycleActions({ includeArchived: 'archived' }),
    );

    await act(async () => {
      await result.current.unarchiveSession('remote-session');
    });

    expect(mocks.rollbackPendingStatus).toHaveBeenCalledWith({
      deviceId: 'device-1',
      sessionId: 'remote-session',
      status: 'active',
    });
    expect(mocks.releaseRemoteArchivedTombstone).not.toHaveBeenCalled();
    expect(mocks.completePendingStatus).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.unarchiveFailed');
  });

  it('pauses confirmed automations before archiving, deletes on success and conditionally resumes on failure', async () => {
    const schedules = [
      { id: 'sched-local', name: 'PR #1', targetSessionId: 'session-1', deviceId: null, deletable: true },
      { id: 'sched-remote', name: 'PR #2', targetSessionId: 'worker-2', deviceId: 'mac-2', deletable: true },
    ];
    const pausedIds = new Set<string>();
    const snapshot = (id: string) => ({
      ...schedules.find(item => item.id === id),
      source: 'user',
      status: pausedIds.has(id) ? 'paused' : 'active',
      createdAt: 10,
      updatedAt: pausedIds.has(id) ? 20 : 10,
    });
    mocks.scheduleGet.mockImplementation(snapshot);
    mocks.schedulePause.mockImplementation((id: string) => {
      pausedIds.add(id);
      return snapshot(id);
    });
    mocks.deviceLinkInvoke.mockImplementation((_deviceId: string, channel: string, [id]: [string]) => {
      if (channel === 'maker:schedule:pause') pausedIds.add(id);
      return snapshot(id);
    });
    const { result } = renderHook(() => useSessionLifecycleActions());

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'session-1',
        prepareArchive: async () => ({
          discardWorktreeChanges: true,
          deleteSchedules: schedules,
        }),
      });
    });

    expect(mocks.setStatus).toHaveBeenCalledWith('session-1', 'archived', { kind: 'local' }, true);
    expect(mocks.schedulePause).toHaveBeenCalledWith('sched-local');
    expect(mocks.schedulePause.mock.invocationCallOrder[0]).toBeLessThan(mocks.setStatus.mock.invocationCallOrder[0]);
    expect(mocks.deviceLinkInvoke).toHaveBeenNthCalledWith(2, 'mac-2', 'maker:schedule:pause', ['sched-remote']);
    expect(mocks.deviceLinkInvoke.mock.invocationCallOrder[1]).toBeLessThan(mocks.setStatus.mock.invocationCallOrder[0]);
    expect(mocks.scheduleDelete).toHaveBeenCalledWith('sched-local');
    expect(mocks.deviceLinkInvoke).toHaveBeenCalledWith('mac-2', 'maker:schedule:delete', ['sched-remote']);
    expect(mocks.setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.scheduleDelete.mock.invocationCallOrder[0],
    );
    expect(mocks.toastError).not.toHaveBeenCalled();

    pausedIds.clear();
    mocks.scheduleDelete.mockClear();
    mocks.deviceLinkInvoke.mockClear();
    mocks.toastError.mockClear();
    mocks.setStatus.mockRejectedValueOnce(new Error('db write failed'));

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'session-1',
        prepareArchive: async () => ({
          discardWorktreeChanges: false,
          deleteSchedules: schedules,
        }),
      });
    });

    expect(mocks.scheduleDelete).not.toHaveBeenCalled();
    expect(mocks.deviceLinkInvoke).not.toHaveBeenCalledWith('mac-2', 'maker:schedule:delete', ['sched-remote']);
    expect(mocks.scheduleResume).toHaveBeenCalledWith('sched-local', snapshot('sched-local'));
    expect(mocks.deviceLinkInvoke).toHaveBeenCalledWith('mac-2', 'maker:schedule:resume', ['sched-remote', snapshot('sched-remote')]);
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.archiveFailed');

    pausedIds.clear();
    mocks.toastError.mockClear();
    mocks.scheduleDelete.mockRejectedValueOnce(new Error('scheduler busy'));

    await act(async () => {
      await result.current.runSessionAction('session-1', 'archive', {
        activeSessionId: 'session-1',
        prepareArchive: async () => ({
          discardWorktreeChanges: false,
          deleteSchedules: [schedules[0]!],
        }),
      });
    });

    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.confirmArchive.deleteScheduleFailed');
  });
});

it('displays an unconfirmed remote deletion as a warning', async () => {
  mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'device-1' });
  mocks.setStatus.mockRejectedValueOnce(new Error('[REMOTE_RESULT_UNKNOWN] Task deletion could not be confirmed'));
  const { result } = renderHook(() => useSessionLifecycleActions());
  await act(async () => { await result.current.runSessionAction('session-1', 'delete', { activeSessionId: null }); });
  expect(mocks.setStatus).toHaveBeenCalledOnce();
  expect(mocks.purgeSession).not.toHaveBeenCalled();
  expect(mocks.toastWarning).toHaveBeenCalledWith('ccAgent.sidebar.deleteUnconfirmed');
  expect(mocks.toastError).not.toHaveBeenCalled();
});

it('applies a confirmed deletion to the original remote shard without a list read', async () => {
  mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'device-link', deviceId: 'device-1' });
  mocks.setStatus.mockResolvedValueOnce({ id: 'session-1', status: 'deleted' });
  const { result } = renderHook(() => useSessionLifecycleActions());
  await act(async () => { await result.current.runSessionAction('session-1', 'delete', { activeSessionId: null }); });
  expect(mocks.applyRemotePatch).toHaveBeenCalledExactlyOnceWith('device-1', 'session-1', { status: 'deleted' });
  expect(mocks.refreshSessions).not.toHaveBeenCalled();
  expect(mocks.toastWarning).not.toHaveBeenCalled();
  expect(mocks.toastError).not.toHaveBeenCalled();
});

it('resets saved scroll bookmark on archive and clears it on delete', async () => {
  const sessionId = 'session-archive-scroll-reset';
  clearSessionScroll(sessionId);
  saveSessionScroll(sessionId, {
    windowAnchorKey: 'msg-early',
    viewportTopKey: 'msg-early',
    offset: 120,
    isNearBottom: false,
    readingTail: { clientId: 'msg-tail' },
  });
  const prevHash = window.location.hash;
  window.location.hash = `#/cc-agent/${sessionId}`;
  const { result } = renderHook(() => useSessionLifecycleActions());

  try {
    await act(async () => {
      await result.current.runSessionAction(sessionId, 'archive', {
        activeSessionId: sessionId,
      });
    });

    const afterArchive = readSessionScroll(sessionId);
    expect(afterArchive === undefined || afterArchive.isNearBottom === true).toBe(true);
  } finally {
    window.location.hash = prevHash;
  }

  saveSessionScroll(sessionId, {
    windowAnchorKey: 'msg-early',
    viewportTopKey: 'msg-early',
    offset: 40,
    isNearBottom: false,
  });
  await act(async () => {
    await result.current.runSessionAction(sessionId, 'delete', {
      activeSessionId: null,
    });
  });
  expect(readSessionScroll(sessionId)).toBeUndefined();
});

it('keeps a linked-device paused queue edit when archiving a local row sharing the same session id', async () => {
  const sessionId = 'shared-origin-session';
  const releaseRemoteLock = vi.fn();
  const edit = {
    sessionId,
    clientId: 'q-remote',
    draftKey: queueComposerEditDraftKey(sessionId, 'q-remote'),
    originalAttachmentIds: [],
  };
  beginQueueComposerEditSession(edit, vi.fn(), releaseRemoteLock, 'remote-device-1');
  mocks.getStickySessionDeviceId.mockReturnValue('remote-device-1');
  mocks.setStatus.mockResolvedValue({ id: sessionId, status: 'archived' });

  try {
    const { result } = renderHook(() => useSessionLifecycleActions());
    await act(async () => {
      await result.current.runSessionAction(sessionId, 'archive', {
        activeSessionId: null,
        statusWriteTarget: { kind: 'local' },
      });
    });

    expect(getQueueComposerEdit(sessionId)).toEqual(edit);
    expect(releaseRemoteLock).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.runSessionAction(sessionId, 'archive', {
        activeSessionId: null,
        statusWriteTarget: { kind: 'device-link', deviceId: 'remote-device-1' },
      });
    });

    expect(getQueueComposerEdit(sessionId)).toBeNull();
    expect(releaseRemoteLock).toHaveBeenCalledTimes(1);
  } finally {
    discardQueueComposerEditSession(sessionId, { ignoreSaving: true, releaseLock: false });
  }
});
