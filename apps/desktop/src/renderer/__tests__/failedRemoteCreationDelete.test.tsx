// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';
import { act, cleanup, render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { loadSidebarCallback } from '@/features/cc-agent/__tests__/loadSidebarCallback';
import { useSessionLifecycleActions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import { resumePersistedRemoteCreation } from '@/features/cc-agent/remoteSessionHandoff';
import { capturePreviewDeletion, remoteProjectsStore, subscribeRemoteSessionRemoval } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { sessionsStore } from '@/lib/sessionsStore';
import {
  hasPersistedRemoteOutboxSession, hydrateDesktopRemoteOutbox, notifyRemoteOutboxReconnect,
  recordPendingRemoteCreation, registerDesktopRemoteOutboxHandlers, resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import type { DesktopRemoteOutboxCreationRecord } from '../../main/maker-host/remoteOutboxStoreCore';

vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({}) }));

const sessionId = 'failed-preview';
const deviceId = 'fixture-device';
const clientId = 'first-message';
const failed: DesktopRemoteOutboxCreationRecord = {
  id: 'creation:' + sessionId, kind: 'creation', sessionId, clientId, deviceId, deviceName: 'Fixture',
  title: 'Unsent', state: 'failed', createdAt: 1, updatedAt: 2, localSeq: 1,
  createArgs: { id: sessionId, agentKind: 'codex', workspaceKind: 'project', workingDir: '/project' },
  firstMessage: { clientId, content: 'keep this draft', createdAt: '2026-12-15T00:00:00Z' },
};
let records: DesktopRemoteOutboxCreationRecord[];
const invoke = vi.fn(async () => { throw new Error('[NOT_FOUND] missing session'); });
const send = vi.fn(async () => true);
const remove = vi.fn(async (id: Pick<typeof failed, 'kind' | 'clientId' | 'sessionId'>) => {
  const before = records.length;
  records = records.filter(row => row.kind !== id.kind || row.clientId !== id.clientId || row.sessionId !== id.sessionId);
  return before > records.length;
});

async function restart(connected = true) {
  resetDesktopRemoteOutboxForTest();
  remoteProjectsStore.clear();
  if (connected) remoteProjectsStore.setDeviceSessions(deviceId, 'Fixture', []);
  registerDesktopRemoteOutboxHandlers({
    onRehydrateCreation: record => { void resumePersistedRemoteCreation(record, send); },
  });
  await hydrateDesktopRemoteOutbox('fixture');
  notifyRemoteOutboxReconnect(deviceId);
  return remoteProjectsStore.getCreationPreview(sessionId);
}

beforeEach(() => {
  vi.stubGlobal('AbortController', transferableAbortController().constructor);
  setDataOwnerGeneration('fixture');
  records = [failed];
  vi.stubGlobal('electronAPI', {
    deviceLink: { invoke, getState: async () => ({}) },
    remoteOutbox: {
      list: async () => [...records], remove,
      upsert: async (record: typeof failed) => { records = [record]; return record; },
    },
  });
});

afterEach(() => {
  cleanup();
  resetDesktopRemoteOutboxForTest();
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openDelete(connected = true) {
  const session = (await restart(connected))!.row;
  let runSessionAction!: ReturnType<typeof useSessionLifecycleActions>['runSessionAction'];
  function Task() {
    runSessionAction = useSessionLifecycleActions().runSessionAction;
    return null;
  }
  const router = createMemoryRouter([
    { path: '/cc-agent/:id', element: <Task /> },
  ], { initialEntries: ['/cc-agent/' + sessionId] });
  render(<RouterProvider router={router} />);
  const setConfirm = vi.fn();
  const sessionsById = new Map([[sessionId, session]]);
  const bindings = {
    t: (key: string) => key, sessionsById, sessionsByIdRef: { current: sessionsById }, setConfirm,
    remoteProjectsStore, capturePreviewDeletion, isRemoteSessionWriteBlocked, isSharedTaskPeer: () => false,
    resolveWorktreeRemovalPreflight: vi.fn(), deleteWorktreeWarningKey: () => null,
    viewedSessionId: sessionId, viewedSessionDeviceId: deviceId, runSessionAction, resolveSessionRemovalRedirect: async () => '/cc-agent/next',
    closeOwnedSharedTask: async () => true, CONFIRM_INITIAL: { open: false }, toast: { warning: vi.fn(), error: vi.fn() },
  };
  const open = async () => {
    await loadSidebarCallback('handleActionClick', bindings)(sessionId, 'delete', undefined, session);
    expect(setConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ open: true, sessionId }));
  };
  await open();
  const confirmDelete = () => loadSidebarCallback('handleConfirm', {
    ...bindings, confirm: setConfirm.mock.lastCall![0],
  })();
  return {
    router, session, bindings, open, confirmDelete,
    accept: () => act(async () => { await confirmDelete(); }),
    cancel: () => loadSidebarCallback('handleCancelConfirm', bindings)(),
  };
}

it.each([true, false])('discards only the confirmed failed preview and does not resume it (connected %s)', async connected => {
  const { accept, router, bindings } = await openDelete(connected);
  const forget = vi.fn();
  const unsubscribe = subscribeRemoteSessionRemoval(forget);
  try {
    await accept();
    expect(forget).toHaveBeenCalledExactlyOnceWith(sessionId);
  } finally {
    unsubscribe();
  }
  expect(invoke).not.toHaveBeenCalled();
  expect(bindings.resolveWorktreeRemovalPreflight).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledExactlyOnceWith({ sessionId, clientId, kind: 'creation' });
  expect(hasPersistedRemoteOutboxSession(sessionId)).toBe(false);
  expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
  expect(router.state.location.pathname).toBe('/cc-agent/next');
  expect(await restart()).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it('preserves editing on cancel and on storage failure, then lets the user retry', async () => {
  const { cancel, open, accept, router, bindings } = await openDelete();
  cancel();
  expect(bindings.setConfirm).toHaveBeenLastCalledWith({ open: false });
  expect(remove).not.toHaveBeenCalled();
  expect(remoteProjectsStore.getCreationPreview(sessionId)?.editAfterFailure).toBeTypeOf('function');
  await open();
  remove.mockRejectedValueOnce(new Error('EBUSY'));
  await accept();
  expect(router.state.location.pathname).toBe('/cc-agent/' + sessionId);
  expect(records).toEqual([failed]);
  expect(remoteProjectsStore.getCreationPreview(sessionId)?.editAfterFailure).toBeTypeOf('function');
  await open();
  await accept();
  expect(records).toEqual([]);
  expect(invoke).not.toHaveBeenCalled();
});

it.each(['owner', 'real row', 'retry', 'different device on disk', 'pending on disk'] as const)(
  'does not redirect, remove or fall through to a remote write after a change to %s', async change => {
    const { accept, router, session } = await openDelete();
    if (change === 'owner') setDataOwnerGeneration('fixture');
    if (change === 'real row') remoteProjectsStore.setDeviceSessions(deviceId, 'Fixture', [session]);
    if (change === 'retry') await recordPendingRemoteCreation({ ...failed, clientId: 'retry' });
    if (change === 'different device on disk') records = [{ ...failed, deviceId: 'other' }];
    if (change === 'pending on disk') records = [{ ...failed, state: 'creating' }];
    await accept();
    expect(router.state.location.pathname).toBe('/cc-agent/' + sessionId);
    expect(remove).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
    expect(remoteProjectsStore.getCreationPreview(sessionId)).toBeDefined();
    if (change === 'real row') expect(capturePreviewDeletion(session)).toBeUndefined();
  },
);

it('does not clear a replacement preview while a removal is pending', async () => {
  const { confirmDelete, router } = await openDelete();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<boolean>();
  remove.mockImplementationOnce(async () => { started.resolve(); return response.promise; });
  await act(async () => {
    const done = confirmDelete();
    await started.promise;
    const next = await recordPendingRemoteCreation({ ...failed, clientId: 'next' });
    const initial = remoteProjectsStore.getCreationPreview(sessionId)!;
    remoteProjectsStore.setCreationPreview({
      row: initial.row, message: { ...initial.message, clientId: next.clientId },
    });
    response.resolve(true);
    await done;
  });
  expect(router.state.location.pathname).toBe('/cc-agent/' + sessionId);
  expect(remoteProjectsStore.getCreationPreview(sessionId)?.message.clientId).toBe('next');
  expect(records).toMatchObject([{ clientId: 'next', state: 'queued' }]);
});

it('leaves real rows on other devices alone and never treats them as a failed preview', async () => {
  const { accept, session, router, bindings } = await openDelete();
  const other = { ...session, deviceLinkDeviceId: 'other' };
  remoteProjectsStore.setDeviceSessions('other', 'Other', [other]);
  bindings.viewedSessionDeviceId = 'other';
  const forget = vi.fn();
  const unsubscribe = subscribeRemoteSessionRemoval(forget);
  try {
    await accept();
    expect(forget).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
  expect(router.state.location.pathname).toBe('/cc-agent/' + sessionId);
  expect(remoteProjectsStore.getDeviceSessions('other')).toHaveLength(1);
  expect(remoteProjectsStore.getSessionDeviceId(sessionId)).toBe('other');
  expect(invoke).not.toHaveBeenCalled();
});

it('keeps the local history entry when a matching local task appears during discard', async () => {
  const { accept, session } = await openDelete();
  const findLocal = vi.spyOn(sessionsStore, 'findById').mockReturnValue(null);
  const forget = vi.fn();
  const unsubscribe = subscribeRemoteSessionRemoval(forget);
  remove.mockImplementationOnce(async () => {
    records = [];
    findLocal.mockReturnValue({ ...session, deviceLinkDeviceId: undefined });
    return true;
  });
  try {
    await accept();
    expect(remoteProjectsStore.getCreationPreview(sessionId)).toBeUndefined();
    expect(findLocal).toHaveBeenCalledWith(sessionId);
    expect(forget).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    findLocal.mockRestore();
  }
});

it('bulk delete preflights and writes only the real task in a mixed selection', async () => {
  const { session, bindings } = await openDelete(false);
  const real = { ...session, id: 'actual', deviceLinkConnectionStatus: 'connected' as const };
  remoteProjectsStore.setDeviceSessions(deviceId, 'Fixture', [real]);
  const setStatus = vi.fn();
  const summarize = vi.fn(async () => ({}));
  const purgeSession = vi.fn();
  const navigate = vi.fn();
  await loadSidebarCallback('handleBulkDelete', {
    ...bindings, bulkActionPending: null, selectedSessions: [session, real],
    sessions: [], allSessionsForAttention: [], remoteProjectSessions: [session, real],
    confirmDialog: async () => true, summarizeWorktreesForRemoval: summarize, setBulkActionPending: vi.fn(),
    sidebarScrollRef: { current: null }, getVisibleSidebarSessionIds: () => [sessionId, real.id],
    makerChatStore: { closeSessionQuery: vi.fn(), purgeSession },
    sessionService: { resolveStatusWriteTarget: async () => ({ kind: 'device-link', deviceId }), setStatus },
    discardComposerDraft: vi.fn(), cleanupSessionLayoutPrefs: vi.fn(), canRedirectAfterDelete: () => true,
    navigate, setSelectedSessionIds: vi.fn(), setSelectionAnchorSessionId: vi.fn(), toast: { success: vi.fn() },
  })();
  expect(summarize).toHaveBeenCalledExactlyOnceWith([real], 'delete');
  expect(setStatus).toHaveBeenCalledExactlyOnceWith(real.id, 'deleted', { kind: 'device-link', deviceId }, undefined, undefined);
  expect(purgeSession).toHaveBeenCalledExactlyOnceWith(real.id);
  expect(records).toEqual([]);
  expect(navigate).toHaveBeenCalledWith('/cc-agent/next');
});

it.each([undefined, 'second-device'])('refuses an ambiguous bulk selection with the same id on %s', async otherDevice => {
  const { session, bindings } = await openDelete();
  const other = { ...session, deviceLinkDeviceId: otherDevice };
  const rows = {
    sessions: otherDevice ? [] : [other], allSessionsForAttention: [],
    remoteProjectSessions: otherDevice ? [other, session] : [session],
  };
  const sessionsById = loadSidebarCallback('sessionsById', rows)();
  const selectedSessions = loadSidebarCallback('selectedSessions', {
    sessionsById, selectedSessionIds: new Set([other.id]),
  })();
  const confirmDialog = vi.fn(async () => true);
  const error = vi.fn();
  await loadSidebarCallback('handleBulkDelete', {
    ...bindings, ...rows, bulkActionPending: null, selectedSessions, confirmDialog, toast: { error },
  })();
  expect(error).toHaveBeenCalledWith('ccAgent.sidebar.deleteFailed');
  expect(confirmDialog).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(records).toEqual([failed]);
});

it.each([undefined, 'other'])('never deletes the real row on %s through a conflicting preview', async otherDevice => {
  const { cancel, bindings, session } = await openDelete();
  cancel();
  bindings.setConfirm.mockClear();
  const other = { ...session, deviceLinkDeviceId: otherDevice };
  await loadSidebarCallback('handleActionClick', bindings)(sessionId, 'delete', undefined, other);
  expect(bindings.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.deleteFailed');
  expect(bindings.setConfirm).not.toHaveBeenCalled();
  expect(bindings.resolveWorktreeRemovalPreflight).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(records).toEqual([failed]);
});

it('refuses deletion of an in-flight standalone creation', async () => {
  const { cancel, bindings, session } = await openDelete();
  cancel();
  const preview = remoteProjectsStore.getCreationPreview(sessionId)!;
  remoteProjectsStore.setCreationPreview({ ...preview, dispatching: true, editAfterFailure: undefined });
  bindings.setConfirm.mockClear();
  await loadSidebarCallback('handleActionClick', bindings)(sessionId, 'delete', undefined, session);
  expect(bindings.setConfirm).not.toHaveBeenCalled();
  expect(bindings.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.deleteFailed');
  expect(remove).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
