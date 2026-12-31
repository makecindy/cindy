// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions, ConfirmWithCheckboxOptions } from '@/components/ui/confirm-dialog-provider';
import { Toast } from '@/components/ui/toast/Toast';
import { __testing as owner, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getOfflineInboxIntent,
  queueOfflineSessionArchive,
  resetOfflineInboxIntents,
} from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { ApiError } from '@/lib/httpClient';
import { emitRefresh } from '@/lib/sessionsBus';
import * as sessionService from '@/lib/sessionService';
import { getToastSnapshot, toast } from '@/lib/toast';
import {
  projectIdentityKeyForSession,
  type ProjectNode,
} from '../../lib/projectGrouping';
import { useBulkSessionArchive } from '../useBulkSessionArchive';
import { useSessionGroupArchive } from '../useSessionGroupArchive';
import type { ProjectArchiveRequest } from '../../../../../shared/projectArchive';

const liveRunning = vi.hoisted(() => new Map<string, { isRunning: boolean }>());
const releaseRemoteArchivedTombstone = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args ? `${key}:${JSON.stringify(args)}` : key,
  }),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(),
  setStatus: vi.fn(),
  restoreIfArchived: vi.fn(),
  patchMeta: vi.fn(),
  resolveStatusWriteTarget: vi.fn(),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    closeSessionQuery: vi.fn(),
    purgeSession: vi.fn(),
    getRunningSnapshot: () => liveRunning,
    releaseRemoteArchivedTombstone,
  },
}));

vi.mock('@/lib/worktreeRemovalWarning', () => ({
  summarizeWorktreesForRemoval: vi.fn(async () => ({
    dirtyCount: 0,
    gitOperationCount: 0,
    unverifiedCount: 0,
  })),
}));

vi.mock('@/features/scheduler/lib/archiveScheduleWarning', () => ({
  archiveScheduleWarningMany: vi.fn(async () => ''),
}));

vi.mock('@/lib/sessionsBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessionsBus')>()),
  emitRefresh: vi.fn(),
}));

function makeSession(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    userId: 'user-1',
    title: id,
    workingDir: `/dialogues/${id}`,
    workspaceKind: 'dialogue',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    permissionMode: 'default',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    archivedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    remoteHostId: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...patch,
  };
}

function makeProjectNode(
  sessions: Session[],
  patch: Partial<Omit<ProjectNode, 'sessions'>> & { workingDir: string },
): ProjectNode {
  const scope = patch.scope ?? 'local';
  const defaultKey =
    (sessions[0] !== undefined ? projectIdentityKeyForSession(sessions[0]) : null) ??
    `${scope}:${patch.workingDir}`;
  return {
    projectKey: defaultKey,
    scope,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: 'Demo',
    segments: 1,
    latestActivityAt: '2026-12-30T00:00:00.000Z',
    ...patch,
    sessions,
  };
}

function createFakeLocalDb(initialSessions: readonly Session[]) {
  const rows = new Map<string, Session>(initialSessions.map((row) => [row.id, { ...row }]));
  let seq = 1;

  vi.mocked(sessionService.get).mockImplementation(async (id) => {
    const row = rows.get(id);
    if (!row) throw new ApiError('NOT_FOUND', 0, 'Session not found');
    return { ...row };
  });

  vi.mocked(sessionService.setStatus).mockImplementation(async (id, status, target) => {
    const existing = rows.get(id) ?? makeSession(id);
    const archivedAt =
      status === 'archived'
        ? `2026-12-31T06:00:0${seq++}.000Z`
        : status === 'active'
          ? null
          : existing.archivedAt ?? null;
    const updated: Session = {
      ...existing,
      status,
      archivedAt,
      pinnedAt: status === 'archived' ? null : existing.pinnedAt,
      ...(target?.kind === 'device-link' ? { deviceLinkDeviceId: target.deviceId } : {}),
    };
    rows.set(id, updated);
    return { ...updated };
  });

  vi.mocked(sessionService.restoreIfArchived).mockImplementation(async (id, expected) => {
    const row = rows.get(id);
    if (!row) throw new ApiError('NOT_FOUND', 0, 'Session not found');
    if (
      row.status !== 'archived' ||
      row.workingDir !== expected.workingDir ||
      row.workspaceKind !== expected.workspaceKind ||
      (row.remoteHostId ?? null) !== (expected.remoteHostId ?? null)
    ) {
      return null;
    }
    const restored: Session = { ...row, status: 'active', archivedAt: null };
    rows.set(id, restored);
    return { ...restored };
  });

  vi.mocked(sessionService.patchMeta).mockImplementation(async (id, patch) => {
    const row = rows.get(id);
    if (!row) throw new ApiError('NOT_FOUND', 0, 'Session not found');
    const updated: Session = {
      ...row,
      ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    };
    rows.set(id, updated);
    return { ...updated };
  });

  return { rows, nextTimestamp: () => `2026-12-31T06:01:0${seq++}.000Z` };
}

function mountBulk(
  selectedSessions: readonly Session[],
  options: {
    runningSessionIds?: ReadonlySet<string>;
    viewedSessionId?: string;
    patchLocal?: ReturnType<typeof vi.fn<(id: string, patch: Partial<Session>) => void>>;
    refreshSessions?: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
    navigate?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const patchLocal = options.patchLocal ?? vi.fn<(id: string, patch: Partial<Session>) => void>();
  const refreshSessions = options.refreshSessions ?? vi.fn<() => Promise<unknown>>(async () => undefined);
  const navigate = options.navigate ?? vi.fn();
  const confirmDialog = vi.fn<(opts: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>>(
    async () => true,
  );

  const view = renderHook(
    ({ list }: { list: readonly Session[] }) => {
      const [pending, setBulkActionPending] = useState<'archive' | 'delete' | null>(null);
      const [, setSelectedSessionIds] = useState(() => new Set(list.map((s) => s.id)));
      const [, setSelectionAnchorSessionId] = useState<string | null>(list[0]?.id ?? null);
      const archive = useBulkSessionArchive({
        bulkActionPending: pending,
        selectedSessions: list,
        runningSessionIds: options.runningSessionIds ?? new Set<string>(),
        confirmDialog,
        patchLocal,
        refreshSessions,
        viewedSessionId: options.viewedSessionId ?? selectedSessions[0]?.id,
        navigate,
        setBulkActionPending,
        setSelectedSessionIds,
        setSelectionAnchorSessionId,
      });
      return { archive };
    },
    { initialProps: { list: selectedSessions } },
  );

  return { view, patchLocal, refreshSessions, navigate, confirmDialog };
}

function mountGroup(
  sessions: readonly Session[],
  options: {
    runningSessionIds?: ReadonlySet<string>;
    viewedSessionId?: string;
    patchLocal?: ReturnType<typeof vi.fn<(id: string, patch: Partial<Session>) => void>>;
    refreshSessions?: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
    navigate?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const patchLocal = options.patchLocal ?? vi.fn<(id: string, patch: Partial<Session>) => void>();
  const refreshSessions = options.refreshSessions ?? vi.fn<() => Promise<unknown>>(async () => undefined);
  const navigate = options.navigate ?? vi.fn();
  const confirmDialog = vi.fn<(opts: ConfirmOptions) => Promise<boolean>>(async () => true);

  const view = renderHook(
    ({ list }: { list: readonly Session[] }) =>
      useSessionGroupArchive({
        sessions: list,
        runningSessionIds: options.runningSessionIds ?? new Set<string>(),
        status: 'active',
        confirmDialog,
        refreshSessions,
        patchLocal,
        viewedSessionId: options.viewedSessionId ?? list[0]?.id,
        navigate,
      }),
    { initialProps: { list: sessions } },
  );

  return { view, patchLocal, refreshSessions, navigate, confirmDialog };
}

function clearToasts(): void {
  vi.useFakeTimers();
  try {
    toast.dismissAll();
    vi.advanceTimersByTime(500);
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  liveRunning.clear();
  clearToasts();
  remoteProjectsStore.clear();
  resetOfflineInboxIntents();
  setDataOwnerGeneration('account-A');
  vi.mocked(sessionService.resolveStatusWriteTarget).mockResolvedValue({ kind: 'local' });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      binding: { resolveSession: vi.fn(async () => ({ attached: false })) },
      deviceLink: {
        invoke: vi.fn(),
        offlineInboxIntents: {
          upsert: vi.fn(async (intent: unknown) => [intent]),
          remove: vi.fn(async () => []),
        },
      },
      localDb: {
        sessions: {
          projectArchive: vi.fn(),
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  clearToasts();
  remoteProjectsStore.clear();
  resetOfflineInboxIntents();
  owner.reset();
});

describe('bulk archive undo: multi-select', () => {
  it('restores only sessions archived in this batch, updates sidebar, and does not navigate back', async () => {
    const previouslyArchived = makeSession('prev-archived', {
      status: 'archived',
      archivedAt: '2026-12-29T00:00:00.000Z',
    });
    const running = makeSession('running-task');
    const a = makeSession('a');
    const b = makeSession('b');
    const db = createFakeLocalDb([previouslyArchived, running, a, b]);

    const { view, patchLocal, refreshSessions, navigate } = mountBulk(
      [previouslyArchived, running, a, b],
      { runningSessionIds: new Set(['running-task']), viewedSessionId: 'a' },
    );

    await act(async () => {
      await view.result.current.archive();
    });

    expect(navigate).toHaveBeenCalledWith('/cc-agent');
    navigate.mockClear();
    patchLocal.mockClear();
    refreshSessions.mockClear();
    vi.mocked(emitRefresh).mockClear();

    const archiveToast = getToastSnapshot()[0];
    expect(archiveToast).toBeDefined();
    expect(archiveToast.duration).toBe(8000);
    expect(archiveToast.action?.label).toBe('taskManagement.undo');

    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.message === 'ccAgent.sidebar.unarchiveAll.unarchived:{"count":2}',
      )).toBe(true);
    });

    expect(db.rows.get('a')?.status).toBe('active');
    expect(db.rows.get('b')?.status).toBe('active');
    expect(db.rows.get('prev-archived')?.status).toBe('archived');
    expect(db.rows.get('running-task')?.status).toBe('active');
    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(2);
    expect(patchLocal).toHaveBeenCalledWith('a', { status: 'active', archivedAt: null });
    expect(patchLocal).toHaveBeenCalledWith('b', { status: 'active', archivedAt: null });
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(emitRefresh).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('offers undo on partial archive failure and omits undo when all fail', async () => {
    const a = makeSession('a');
    const b = makeSession('b');
    const db = createFakeLocalDb([a, b]);
    const originalSetStatus = vi.mocked(sessionService.setStatus).getMockImplementation()!;
    vi.mocked(sessionService.setStatus).mockImplementation(async (id, status, target) => {
      if (id === 'b' && status === 'archived') throw new Error('disk full');
      return originalSetStatus(id, status, target);
    });

    const { view } = mountBulk([a, b]);
    await act(async () => {
      await view.result.current.archive();
    });

    const partialToast = getToastSnapshot()[0];
    expect(partialToast.variant).toBe('error');
    expect(partialToast.duration).toBe(8000);
    expect(partialToast.action?.label).toBe('taskManagement.undo');

    await act(async () => {
      partialToast.action?.onClick();
    });

    await waitFor(() => {
      expect(db.rows.get('a')?.status).toBe('active');
    });
    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(1);
    expect(sessionService.restoreIfArchived).toHaveBeenCalledWith(
      'a',
      expect.objectContaining({ workspaceKind: 'dialogue' }),
    );

    clearToasts();
    vi.mocked(sessionService.setStatus).mockRejectedValue(new Error('all failed'));
    await act(async () => {
      await view.result.current.archive();
    });
    const allFailedToast = getToastSnapshot()[0];
    expect(allFailedToast.variant).toBe('error');
    expect(allFailedToast.action).toBeUndefined();
  });

  it('skips sessions already restored, deleted, or re-archived before undo', async () => {
    const alreadyRestored = makeSession('restored-early');
    const deleted = makeSession('deleted-early');
    const reArchived = makeSession('re-archived');
    const untouched = makeSession('untouched');
    const db = createFakeLocalDb([alreadyRestored, deleted, reArchived, untouched]);

    const { view } = mountBulk([alreadyRestored, deleted, reArchived, untouched]);
    await act(async () => {
      await view.result.current.archive();
    });

    db.rows.set('restored-early', { ...db.rows.get('restored-early')!, status: 'active', archivedAt: null });
    db.rows.delete('deleted-early');
    db.rows.set('re-archived', {
      ...db.rows.get('re-archived')!,
      status: 'archived',
      archivedAt: db.nextTimestamp(),
    });

    const archiveToast = getToastSnapshot()[0];
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.message === 'ccAgent.sidebar.unarchiveAll.unarchived:{"count":1}',
      )).toBe(true);
    });

    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(1);
    expect(sessionService.restoreIfArchived).toHaveBeenCalledWith(
      'untouched',
      expect.objectContaining({ workspaceKind: 'dialogue' }),
    );
    expect(db.rows.get('re-archived')?.status).toBe('archived');
    expect(db.rows.has('deleted-early')).toBe(false);
    expect(db.rows.get('untouched')?.status).toBe('active');
  });

  it('restores cleared pinnedAt for local and remote pinned sessions', async () => {
    const localPinned = makeSession('local-pin', { pinnedAt: '2026-12-20T10:00:00.000Z' });
    const remotePinned = makeSession('remote-pin', {
      pinnedAt: '2026-12-21T11:00:00.000Z',
      deviceLinkDeviceId: 'mac-office',
      deviceLinkConnectionStatus: 'connected',
    });
    const db = createFakeLocalDb([localPinned, remotePinned]);
    remoteProjectsStore.setDeviceSessions('mac-office', 'Office Mac', [remotePinned]);

    vi.mocked(sessionService.resolveStatusWriteTarget).mockImplementation(async (id) =>
      id === 'remote-pin'
        ? { kind: 'device-link', deviceId: 'mac-office' }
        : { kind: 'local' },
    );
    vi.mocked(window.electronAPI.deviceLink.invoke).mockImplementation(async (_device, channel, [id]) => {
      if (channel === 'local-db:sessions:get' && typeof id === 'string') {
        return db.rows.get(id) ?? null;
      }
      return null;
    });

    const { view, patchLocal } = mountBulk([localPinned, remotePinned]);
    await act(async () => {
      await view.result.current.archive();
    });

    expect(db.rows.get('local-pin')?.pinnedAt).toBeNull();
    expect(db.rows.get('remote-pin')?.pinnedAt).toBeNull();

    const archiveToast = getToastSnapshot()[0];
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.message === 'ccAgent.sidebar.unarchiveAll.unarchived:{"count":2}',
      )).toBe(true);
    });

    expect(sessionService.patchMeta).toHaveBeenCalledWith(
      'local-pin',
      { pinnedAt: '2026-12-20T10:00:00.000Z' },
      { kind: 'local' },
    );
    expect(sessionService.patchMeta).toHaveBeenCalledWith(
      'remote-pin',
      { pinnedAt: '2026-12-21T11:00:00.000Z' },
      { kind: 'device-link', deviceId: 'mac-office' },
    );
    expect(patchLocal).toHaveBeenCalledWith('local-pin', { pinnedAt: '2026-12-20T10:00:00.000Z' });
    expect(releaseRemoteArchivedTombstone).toHaveBeenCalledWith('remote-pin', 'mac-office');
    expect(
      remoteProjectsStore.getDeviceSessions('mac-office').find((row) => row.id === 'remote-pin'),
    ).toMatchObject({
      status: 'active',
      pinnedAt: '2026-12-21T11:00:00.000Z',
    });
  });

  it('reports partialFailure and still refreshes sidebar when local pin restoration fails', async () => {
    const pinned = makeSession('local-pin-fail', { pinnedAt: '2026-12-20T10:00:00.000Z' });
    const db = createFakeLocalDb([pinned]);
    vi.mocked(sessionService.patchMeta).mockRejectedValueOnce(new Error('pin write failed'));

    const { view, patchLocal, refreshSessions } = mountBulk([pinned]);
    await act(async () => {
      await view.result.current.archive();
    });

    patchLocal.mockClear();
    refreshSessions.mockClear();
    vi.mocked(emitRefresh).mockClear();

    const archiveToast = getToastSnapshot()[0];
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.variant === 'error' &&
        item.message === 'ccAgent.sidebar.unarchiveAll.partialFailure:{"ok":0,"fail":1}',
      )).toBe(true);
    });

    expect(db.rows.get('local-pin-fail')?.status).toBe('active');
    expect(patchLocal).toHaveBeenCalledWith('local-pin-fail', { status: 'active', archivedAt: null });
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(emitRefresh).toHaveBeenCalledTimes(1);
  });

  it('reports partialFailure and keeps sidebar updated when remote pin restoration fails', async () => {
    const remotePinned = makeSession('remote-pin-fail', {
      pinnedAt: '2026-12-21T11:00:00.000Z',
      deviceLinkDeviceId: 'mac-office',
      deviceLinkConnectionStatus: 'connected',
    });
    const db = createFakeLocalDb([remotePinned]);
    remoteProjectsStore.setDeviceSessions('mac-office', 'Office Mac', [remotePinned]);
    vi.mocked(sessionService.resolveStatusWriteTarget).mockResolvedValue({
      kind: 'device-link',
      deviceId: 'mac-office',
    });
    vi.mocked(window.electronAPI.deviceLink.invoke).mockImplementation(async (_device, channel, [id]) => {
      if (channel === 'local-db:sessions:get' && typeof id === 'string') {
        return db.rows.get(id) ?? null;
      }
      return null;
    });
    vi.mocked(sessionService.patchMeta).mockRejectedValueOnce(new Error('peer disconnected'));

    const { view } = mountBulk([remotePinned]);
    await act(async () => {
      await view.result.current.archive();
    });

    const archiveToast = getToastSnapshot()[0];
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.variant === 'error' &&
        item.message === 'ccAgent.sidebar.unarchiveAll.partialFailure:{"ok":0,"fail":1}',
      )).toBe(true);
    });

    expect(releaseRemoteArchivedTombstone).toHaveBeenCalledWith('remote-pin-fail', 'mac-office');
    expect(
      remoteProjectsStore.getDeviceSessions('mac-office').find((row) => row.id === 'remote-pin-fail')?.status,
    ).toBe('active');
  });

  it('ignores repeated clicks and keeps consecutive batches independent', async () => {
    const a = makeSession('a');
    const b = makeSession('b');
    const db = createFakeLocalDb([a, b]);

    const { view } = mountBulk([a]);
    await act(async () => {
      await view.result.current.archive();
    });
    const batch1Toast = getToastSnapshot()[0];

    view.rerender({ list: [b] });
    await act(async () => {
      await view.result.current.archive();
    });
    const batch2Toast = getToastSnapshot()[0];
    expect(batch2Toast.id).not.toBe(batch1Toast.id);

    await act(async () => {
      batch1Toast.action?.onClick();
      batch1Toast.action?.onClick();
    });

    await waitFor(() => {
      expect(db.rows.get('a')?.status).toBe('active');
    });
    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(1);
    expect(db.rows.get('b')?.status).toBe('archived');

    await act(async () => {
      batch2Toast.action?.onClick();
    });

    await waitFor(() => {
      expect(db.rows.get('b')?.status).toBe('active');
    });
    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(2);
  });

  it('disables undo after account switch and stops mid-restore on account switch', async () => {
    const a = makeSession('a');
    const b = makeSession('b');
    const db = createFakeLocalDb([a, b]);

    const { view, patchLocal, refreshSessions } = mountBulk([a]);
    await act(async () => {
      await view.result.current.archive();
    });
    const firstToast = getToastSnapshot()[0];

    act(() => {
      setDataOwnerGeneration('account-B');
    });
    expect(getToastSnapshot().find((item) => item.id === firstToast.id)?.exiting).toBe(true);

    await act(async () => {
      firstToast.action?.onClick();
    });
    expect(sessionService.restoreIfArchived).not.toHaveBeenCalled();

    clearToasts();
    patchLocal.mockClear();
    refreshSessions.mockClear();
    db.rows.set('a', makeSession('a'));
    db.rows.set('b', makeSession('b'));
    view.rerender({ list: [a, b] });
    await act(async () => {
      await view.result.current.archive();
    });

    const originalRestore = vi.mocked(sessionService.restoreIfArchived).getMockImplementation()!;
    vi.mocked(sessionService.restoreIfArchived).mockImplementationOnce(async (id, expected) => {
      const result = await originalRestore(id, expected);
      setDataOwnerGeneration('account-C');
      return result;
    });

    patchLocal.mockClear();
    refreshSessions.mockClear();
    const secondToast = getToastSnapshot()[0];
    await act(async () => {
      secondToast.action?.onClick();
    });

    await waitFor(() => {
      expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(1);
    });
    expect(db.rows.get('b')?.status).toBe('archived');
    expect(patchLocal).not.toHaveBeenCalled();
    expect(refreshSessions).not.toHaveBeenCalled();
  });

  it('handles offline queued archive cancel, replayed offline restore, and remote failure counts', async () => {
    const queuedOffline = makeSession('offline-queued', {
      deviceLinkDeviceId: 'dev-off',
      deviceLinkConnectionStatus: 'disconnected',
    });
    const onlineFailing = makeSession('remote-fail', {
      deviceLinkDeviceId: 'dev-online',
      deviceLinkConnectionStatus: 'connected',
    });
    const db = createFakeLocalDb([queuedOffline, onlineFailing]);
    remoteProjectsStore.setDeviceSessions('dev-off', 'Offline Mac', [queuedOffline]);
    remoteProjectsStore.setDeviceSessions('dev-online', 'Online Mac', [onlineFailing]);

    vi.mocked(sessionService.resolveStatusWriteTarget).mockImplementation(async (id) =>
      id === 'remote-fail'
        ? { kind: 'device-link', deviceId: 'dev-online' }
        : { kind: 'local' },
    );

    const { view } = mountBulk([queuedOffline, onlineFailing]);
    await act(async () => {
      await view.result.current.archive();
    });

    expect(getOfflineInboxIntent('dev-off', 'offline-queued')?.kind).toBe('archive');
    expect(db.rows.get('remote-fail')?.status).toBe('archived');

    vi.mocked(window.electronAPI.deviceLink.invoke).mockRejectedValueOnce(new Error('peer offline'));

    const archiveToast = getToastSnapshot()[0];
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.variant === 'error' &&
        item.message === 'ccAgent.sidebar.unarchiveAll.partialFailure:{"ok":1,"fail":1}',
      )).toBe(true);
    });

    expect(getOfflineInboxIntent('dev-off', 'offline-queued')).toBeUndefined();
    expect(db.rows.get('remote-fail')?.status).toBe('archived');

    clearToasts();
    const replayedTask = makeSession('offline-replayed', {
      deviceLinkDeviceId: 'dev-off',
      deviceLinkConnectionStatus: 'disconnected',
    });
    remoteProjectsStore.setDeviceSessions('dev-off', 'Offline Mac', [replayedTask]);
    view.rerender({ list: [replayedTask] });
    await act(async () => {
      await view.result.current.archive();
    });

    resetOfflineInboxIntents();
    const archivedReplayed: Session = {
      ...replayedTask,
      status: 'archived',
      archivedAt: '2026-12-31T06:05:00.000Z',
    };
    db.rows.set('offline-replayed', archivedReplayed);
    remoteProjectsStore.setDeviceSessions('dev-off', 'Offline Mac', [archivedReplayed], 'archived');
    vi.mocked(window.electronAPI.deviceLink.invoke).mockResolvedValueOnce(archivedReplayed);

    const replayedToast = getToastSnapshot()[0];
    await act(async () => {
      replayedToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.message === 'ccAgent.sidebar.unarchiveAll.unarchived:{"count":1}',
      )).toBe(true);
    });
    expect(db.rows.get('offline-replayed')?.status).toBe('active');

    clearToasts();
    const reQueued = makeSession('offline-requeued', {
      deviceLinkDeviceId: 'dev-off',
      deviceLinkConnectionStatus: 'disconnected',
    });
    remoteProjectsStore.setDeviceSessions('dev-off', 'Offline Mac', [reQueued]);
    view.rerender({ list: [reQueued] });
    await act(async () => {
      await view.result.current.archive();
    });
    const oldIntent = getOfflineInboxIntent('dev-off', 'offline-requeued');
    expect(oldIntent?.kind).toBe('archive');

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-31T06:10:00.000Z'));
      await queueOfflineSessionArchive('dev-off', 'offline-requeued', reQueued);
    } finally {
      vi.useRealTimers();
    }
    expect(getOfflineInboxIntent('dev-off', 'offline-requeued')?.createdAt).not.toBe(
      oldIntent?.createdAt,
    );

    const requeuedToast = getToastSnapshot()[0];
    await act(async () => {
      requeuedToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.variant === 'warning' &&
        item.message === 'ccAgent.sidebar.unarchiveAll.nothingToRestore',
      )).toBe(true);
    });
    expect(getOfflineInboxIntent('dev-off', 'offline-requeued')?.kind).toBe('archive');
  });
});

describe('bulk archive undo: session groups', () => {
  it('restores dialogue group batch with state checks, one-shot guard, and no navigation', async () => {
    const a = makeSession('dlg-a');
    const b = makeSession('dlg-b');
    const pinned = makeSession('dlg-pin', { pinnedAt: '2026-12-20T00:00:00.000Z' });
    const db = createFakeLocalDb([a, b, pinned]);

    const { view, navigate, patchLocal, refreshSessions } = mountGroup([a, b, pinned], {
      viewedSessionId: 'dlg-a',
    });

    await act(async () => {
      await view.result.current({ kind: 'dialogue', sessions: [a, b, pinned] });
    });

    expect(navigate).toHaveBeenCalledWith('/cc-agent');
    navigate.mockClear();
    patchLocal.mockClear();
    refreshSessions.mockClear();

    db.rows.set('dlg-b', {
      ...db.rows.get('dlg-b')!,
      status: 'archived',
      archivedAt: db.nextTimestamp(),
    });

    const archiveToast = getToastSnapshot()[0];
    expect(archiveToast.duration).toBe(8000);
    expect(archiveToast.action?.label).toBe('taskManagement.undo');

    await act(async () => {
      archiveToast.action?.onClick();
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.message === 'ccAgent.sidebar.unarchiveAll.unarchived:{"count":1}',
      )).toBe(true);
    });

    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(1);
    expect(db.rows.get('dlg-a')?.status).toBe('active');
    expect(db.rows.get('dlg-b')?.status).toBe('archived');
    expect(navigate).not.toHaveBeenCalled();
    expect(patchLocal).toHaveBeenCalledWith('dlg-a', { status: 'active', archivedAt: null });
    expect(refreshSessions).toHaveBeenCalledTimes(1);
  });

  it('restores local project group via conditional projectArchive unarchive and omits undo on project removal', async () => {
    const p1 = makeSession('p1', { workspaceKind: 'project', workingDir: '/repo' });
    const p2 = makeSession('p2', { workspaceKind: 'project', workingDir: '/repo' });
    const db = createFakeLocalDb([p1, p2]);
    const project = makeProjectNode([p1, p2], { workingDir: '/repo' });

    const projectArchive = vi.fn(async (request: ProjectArchiveRequest) => {
      if (request.operation === 'preview') {
        return [
          { id: 'p1', blocked: null, hasWorktree: false },
          { id: 'p2', blocked: null, hasWorktree: false },
        ];
      }
      const row = db.rows.get(request.sessionId);
      if (!row) return 'changed';
      if (request.action === 'archive' || request.action === 'archiveOnRemoval') {
        if (row.status !== 'active') return 'changed';
        db.rows.set(request.sessionId, {
          ...row,
          status: 'archived',
          archivedAt: db.nextTimestamp(),
        });
        return 'updated';
      }
      if (row.status !== 'archived') return 'changed';
      db.rows.set(request.sessionId, { ...row, status: 'active', archivedAt: null });
      return 'updated';
    });

    Object.assign(window.electronAPI, {
      localDb: { sessions: { projectArchive } },
    });

    const { view, patchLocal, refreshSessions } = mountGroup([p1, p2]);
    await act(async () => {
      await view.result.current({ kind: 'project', project });
    });

    db.rows.set('p2', { ...db.rows.get('p2')!, status: 'active', archivedAt: null });

    patchLocal.mockClear();
    refreshSessions.mockClear();

    const archiveToast = getToastSnapshot()[0];
    expect(archiveToast.action?.label).toBe('taskManagement.undo');
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.message === 'ccAgent.sidebar.unarchiveAll.unarchived:{"count":1}',
      )).toBe(true);
    });

    expect(projectArchive).toHaveBeenCalledWith({
      operation: 'apply',
      sessionId: 'p1',
      directory: '/repo',
      action: 'unarchive',
      remoteHostId: null,
    });
    expect(projectArchive).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'p2', action: 'unarchive' }),
    );
    expect(db.rows.get('p1')?.status).toBe('active');
    expect(patchLocal).toHaveBeenCalledWith('p1', { status: 'active', archivedAt: null });
    expect(refreshSessions).toHaveBeenCalledTimes(1);

    clearToasts();
    const removalFinish = vi.fn(async () => undefined);
    const removalConfirm = vi.fn(async (_opts: ConfirmWithCheckboxOptions) => ({
      ok: true,
      checked: true,
    }));
    await act(async () => {
      await view.result.current({
        kind: 'project',
        project,
        removal: { confirm: removalConfirm, finish: removalFinish },
      });
    });

    const removalToast = getToastSnapshot()[0];
    expect(removalToast).toBeDefined();
    expect(removalToast.action).toBeUndefined();
    expect(removalFinish).toHaveBeenCalledTimes(1);
  });

  it('restores remote project batch and reports failures accurately', async () => {
    const r1 = makeSession('r1', {
      workspaceKind: 'project',
      workingDir: '/remote-repo',
      deviceLinkDeviceId: 'studio',
      deviceLinkConnectionStatus: 'connected',
    });
    const r2 = makeSession('r2', {
      workspaceKind: 'project',
      workingDir: '/remote-repo',
      deviceLinkDeviceId: 'studio',
      deviceLinkConnectionStatus: 'connected',
    });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [r1, r2]);
    const project = makeProjectNode([r1, r2], {
      scope: 'remote',
      workingDir: '/remote-repo',
      deviceLinkDeviceId: 'studio',
      deviceLinkDeviceName: 'Studio',
      deviceLinkConnectionStatus: 'connected',
    });

    vi.mocked(window.electronAPI.deviceLink.invoke).mockImplementation(async (_device, channel, [request]) => {
      if (channel === 'maker:schedule:list') return [];
      if (channel === 'local-db:sessions:project-archive' && request && typeof request === 'object') {
        const operation = 'operation' in request ? request.operation : undefined;
        const action = 'action' in request ? request.action : undefined;
        const sessionId = 'sessionId' in request ? request.sessionId : undefined;
        if (operation === 'preview') {
          return [
            { id: 'r1', blocked: null, hasWorktree: false },
            { id: 'r2', blocked: null, hasWorktree: false },
          ];
        }
        if (action === 'archive') return 'updated';
        if (sessionId === 'r2') throw new Error('remote unavailable');
        return 'updated';
      }
      return null;
    });

    const { view } = mountGroup([]);
    await act(async () => {
      await view.result.current({ kind: 'project', project });
    });

    const archiveToast = getToastSnapshot()[0];
    expect(archiveToast.action?.label).toBe('taskManagement.undo');
    await act(async () => {
      archiveToast.action?.onClick();
    });

    await waitFor(() => {
      expect(getToastSnapshot().some((item) =>
        item.variant === 'error' &&
        item.message === 'ccAgent.sidebar.unarchiveAll.partialFailure:{"ok":1,"fail":1}',
      )).toBe(true);
    });

    expect(releaseRemoteArchivedTombstone).toHaveBeenCalledWith('r1', 'studio');
    expect(
      remoteProjectsStore.getDeviceSessions('studio').find((row) => row.id === 'r1')?.status,
    ).toBe('active');
  });

  it('keeps consecutive group archive batches independent and stops on account switch', async () => {
    const g1 = makeSession('g1');
    const g2 = makeSession('g2');
    const g3 = makeSession('g3');
    const db = createFakeLocalDb([g1, g2, g3]);

    const { view, patchLocal, refreshSessions } = mountGroup([g1, g2, g3]);
    await act(async () => {
      await view.result.current({ kind: 'dialogue', sessions: [g1] });
    });
    const batch1Toast = getToastSnapshot()[0];

    await act(async () => {
      await view.result.current({ kind: 'dialogue', sessions: [g2, g3] });
    });
    const batch2Toast = getToastSnapshot()[0];

    await act(async () => {
      batch1Toast.action?.onClick();
    });
    await waitFor(() => {
      expect(db.rows.get('g1')?.status).toBe('active');
    });
    expect(db.rows.get('g2')?.status).toBe('archived');
    expect(db.rows.get('g3')?.status).toBe('archived');

    const originalRestore = vi.mocked(sessionService.restoreIfArchived).getMockImplementation()!;
    vi.mocked(sessionService.restoreIfArchived).mockImplementationOnce(async (id, expected) => {
      const result = await originalRestore(id, expected);
      setDataOwnerGeneration('account-B');
      return result;
    });

    patchLocal.mockClear();
    refreshSessions.mockClear();
    await act(async () => {
      batch2Toast.action?.onClick();
    });

    await waitFor(() => {
      expect(db.rows.get('g2')?.status).toBe('active');
    });
    expect(db.rows.get('g3')?.status).toBe('archived');
    expect(patchLocal).not.toHaveBeenCalled();
    expect(refreshSessions).not.toHaveBeenCalled();
  });

  it('exposes an accessible keyboard-activatable undo button in the Toast component', async () => {
    const a = makeSession('a11y-task');
    const db = createFakeLocalDb([a]);

    const { view } = mountBulk([a]);
    await act(async () => {
      await view.result.current.archive();
    });

    const archiveToast = getToastSnapshot()[0];
    render(<Toast item={archiveToast} />);

    const statusRegion = screen.getByRole('status');
    expect(statusRegion.getAttribute('aria-live')).toBe('polite');

    const undoButton = screen.getByRole('button', { name: 'taskManagement.undo' });
    undoButton.focus();
    expect(document.activeElement).toBe(undoButton);
    fireEvent.click(undoButton);

    await waitFor(() => {
      expect(db.rows.get('a11y-task')?.status).toBe('active');
    });
    expect(sessionService.restoreIfArchived).toHaveBeenCalledTimes(1);
  });
});
