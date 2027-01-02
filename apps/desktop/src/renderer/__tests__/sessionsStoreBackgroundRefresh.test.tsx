// @vitest-environment jsdom

import { useState } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { ApiError } from '@/lib/httpClient';
import type { ListStatusFilter } from '@/lib/sessionService';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  setStatus: vi.fn(),
  resolveStatusWriteTarget: vi.fn(),
  restoreIfArchived: vi.fn(),
  disableOrca: vi.fn(),
  confirm: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/lib/makerTransport', () => ({
  makerApiForSticky: () => ({ disableOrca: mocks.disableOrca }),
}));

vi.mock('@/lib/sessionService', () => ({
  list: mocks.list,
  get: mocks.get,
  create: vi.fn(),
  setStatus: mocks.setStatus,
  resolveStatusWriteTarget: mocks.resolveStatusWriteTarget,
  restoreIfArchived: mocks.restoreIfArchived,
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    closeSessionQuery: vi.fn(),
    purgeSession: vi.fn(),
    getRunningSnapshot: () => new Map(),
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

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: mocks.debug,
    info: mocks.info,
    warn: mocks.warn,
    error: mocks.error,
    fatal: vi.fn(),
  }),
}));

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useCCSessionActions, useCCSessions } from '@/hooks/useCCSessions';
import { emitRefresh } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';
import { useBulkSessionArchive } from '@/features/cc-agent/hooks/useBulkSessionArchive';
import { useSessionGroupArchive } from '@/features/cc-agent/hooks/useSessionGroupArchive';
import { useStopOrcaCollabWithoutNavigation } from '@/features/cc-agent/hooks/useStopOrcaCollab';
import { useSyncActiveSessionList } from '@/features/cc-agent/hooks/useSyncActiveSessionList';
import { loadSidebarCallback } from '@/features/cc-agent/__tests__/loadSidebarCallback';

function session(id: string, partial: Partial<Session> = {}): Session {
  return { id, status: 'active', updatedAt: '2026-12-13T00:00:00.000Z', ...partial } as Session;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function dbTimeoutError(): ApiError {
  return new ApiError(
    'UNKNOWN',
    0,
    "Error invoking remote method 'local-db:sessions:list': Error: db worker RPC timeout: op=\"rawAll\" id=20206 exceeded 30s wallElapsedMs=30000",
  );
}

async function flushRejectionCheck(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function captureUnhandledRejections(run: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await flushRejectionCheck();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return unhandled;
}

describe('sessionsStore background refresh regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockReset();
    sessionsStore.reset();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
    mocks.confirm.mockResolvedValue(true);
    mocks.disableOrca.mockResolvedValue({ ok: true });
    mocks.resolveStatusWriteTarget.mockResolvedValue({ kind: 'local' });
    mocks.get.mockImplementation(async (id: string) => session(id));
    mocks.setStatus.mockImplementation(async (id: string, status: Session['status']) =>
      session(id, { status }),
    );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        binding: { resolveSession: vi.fn(async () => ({ attached: false })) },
        cleanupStagedChatAttachments: vi.fn(async () => undefined),
        cleanupSessionImages: vi.fn(async () => undefined),
        worktreeRemovalPreview: vi.fn(async () => ({ hasWorktree: false, dirty: false })),
      },
    });
  });

  afterEach(() => {
    cleanup();
    sessionsStore.reset();
    dataOwnerTesting.reset();
  });

  it('observes local-db:sessions:list timeout after stopping Orca collab without unhandled rejection or cache loss', async () => {
    const lead = session('lead-1');
    mocks.list.mockResolvedValueOnce([lead]);
    await sessionsStore.ensureByFilter('active');

    const timeout = dbTimeoutError();
    mocks.list.mockRejectedValueOnce(timeout);

    const { result } = renderHook(() =>
      useStopOrcaCollabWithoutNavigation({ leadSessionId: 'lead-1' }),
    );

    const unhandled = await captureUnhandledRejections(async () => {
      await act(async () => {
        await expect(result.current.requestStop()).resolves.toBe(true);
      });
    });

    expect(unhandled).toEqual([]);
    expect(sessionsStore.getByFilter('active')).toEqual([lead]);
    expect(mocks.error).toHaveBeenCalledWith(
      'background session list refresh failed',
      { filter: 'active', context: 'stop-orca-collab' },
      timeout,
    );
  });

  it('preserves rejection semantics for await callers of forceRefresh and forceRefreshAll', async () => {
    const existing = session('existing-1');
    mocks.list.mockResolvedValueOnce([existing]);
    await sessionsStore.ensureByFilter('active');

    const timeout = dbTimeoutError();
    mocks.list.mockRejectedValueOnce(timeout);
    await expect(sessionsStore.forceRefresh('active', () => true)).rejects.toBe(timeout);

    mocks.list.mockRejectedValueOnce(timeout);
    await expect(sessionsStore.forceRefreshAll(() => true)).rejects.toBe(timeout);
  });

  it('handles rejection cleanly when refreshInBackground supersedes an in-flight ensureByFilter or another background refresh', async () => {
    const first = deferred<Session[]>();
    const second = deferred<Session[]>();
    const third = deferred<Session[]>();
    mocks.list
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);

    const timeout = dbTimeoutError();
    let observedEnsureError: unknown = null;

    const unhandled = await captureUnhandledRejections(async () => {
      const initialEnsure = sessionsStore.ensureByFilter('active').catch((error: unknown) => {
        observedEnsureError = error;
      });
      sessionsStore.refreshInBackground('active', 'first-bg');
      sessionsStore.refreshInBackground('active', 'second-bg');

      third.reject(timeout);
      first.reject(new Error('stale first failure'));
      second.reject(new Error('stale second failure'));
      await initialEnsure;
    });

    expect(unhandled).toEqual([]);
    expect(observedEnsureError).toBe(timeout);
    expect(mocks.error).toHaveBeenCalledWith(
      'background session list refresh failed',
      { filter: 'active', context: 'first-bg' },
      timeout,
    );
    expect(mocks.error).toHaveBeenCalledWith(
      'background session list refresh failed',
      { filter: 'active', context: 'second-bg' },
      timeout,
    );
  });

  it('suppresses stale writes and warnings when owner changes or store resets while background refresh is in flight', async () => {
    const cached = session('owner-1-task');
    mocks.list.mockResolvedValueOnce([cached]);
    await sessionsStore.ensureByFilter('active');

    const pendingResolve = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(pendingResolve.promise);
    sessionsStore.refreshInBackground('active', 'owner-switch-resolve');
    setDataOwnerGeneration('owner-2', 2);
    pendingResolve.resolve([session('owner-1-late')]);
    await flushRejectionCheck();
    expect(sessionsStore.getByFilter('active')).toEqual([cached]);

    const pendingReject = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(pendingReject.promise);
    const unhandled = await captureUnhandledRejections(async () => {
      sessionsStore.refreshInBackground('active', 'owner-switch-reject');
      setDataOwnerGeneration('owner-3', 3);
      sessionsStore.reset();
      pendingReject.reject(dbTimeoutError());
    });

    expect(unhandled).toEqual([]);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('logs errors instead of silently swallowing internal refreshAllAfterChange and hiddenAt refresh failures', async () => {
    const keep = session('keep-1');
    const hidden = session('hide-1');
    mocks.list.mockResolvedValueOnce([keep, hidden]);
    await sessionsStore.ensureByFilter('active');

    const timeout = dbTimeoutError();
    mocks.list.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);

    const unhandled = await captureUnhandledRejections(async () => {
      sessionsStore.refreshAllAfterChange(() => true);
      await flushRejectionCheck();
      sessionsStore.patchLocal('hide-1', { hiddenAt: '2026-12-13T01:00:00.000Z' });
    });

    expect(unhandled).toEqual([]);
    expect(sessionsStore.getByFilter('active')).toEqual([keep]);
    expect(mocks.error).toHaveBeenCalledWith(
      'background session list refresh failed',
      { filter: 'active', context: 'change-notification' },
      timeout,
    );
    expect(mocks.error).toHaveBeenCalledWith(
      'background session list refresh failed',
      { context: 'hide-session' },
      timeout,
    );
  });

  it('skips redundant refreshes on non-session, remote, and cross-status routes and safely refreshes missing local sessions', async () => {
    const localActive = session('local-1', { status: 'active' });
    const localArchived = session('archived-1', { status: 'archived' });
    mocks.list.mockResolvedValueOnce([localActive]);
    await sessionsStore.ensureByFilter('active');
    mocks.list.mockClear();

    type HookProps = {
      activeSessionId: string | undefined;
      activeViewedDeviceId: string | undefined;
      includeArchived: ListStatusFilter;
      visibleLocalSessions: Session[];
      allLocalSessions: Session[];
    };

    const initialProps: HookProps = {
      activeSessionId: 'local-1',
      activeViewedDeviceId: undefined,
      includeArchived: 'active',
      visibleLocalSessions: [localActive],
      allLocalSessions: [localActive, localArchived],
    };

    const { rerender } = renderHook((props: HookProps) => useSyncActiveSessionList(props), {
      initialProps,
    });

    rerender({ ...initialProps, activeSessionId: 'new' });
    rerender({ ...initialProps, activeSessionId: 'scheduled' });
    rerender({ ...initialProps, activeSessionId: 'boot' });
    rerender({ ...initialProps, activeSessionId: 'new-dialogue' });
    rerender({ ...initialProps, activeSessionId: 'files' });
    rerender({ ...initialProps, activeSessionId: 'remote-1', activeViewedDeviceId: 'device-a' });
    rerender({ ...initialProps, activeSessionId: 'remote-1', activeViewedDeviceId: undefined });
    rerender({ ...initialProps, activeSessionId: 'archived-1', activeViewedDeviceId: undefined });
    expect(mocks.list).not.toHaveBeenCalled();

    const timeout = dbTimeoutError();
    mocks.list.mockRejectedValueOnce(timeout);

    const unhandled = await captureUnhandledRejections(async () => {
      rerender({ ...initialProps, activeSessionId: 'missing-local-2', activeViewedDeviceId: undefined });
    });

    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.list).toHaveBeenCalledWith(1000, 'active', { fresh: true });
    expect(unhandled).toEqual([]);
    expect(sessionsStore.getByFilter('active')).toEqual([localActive]);
    expect(mocks.error).toHaveBeenCalledWith(
      'background session list refresh failed',
      { filter: 'active', context: 'sidebar-active-session-switch' },
      timeout,
    );
  });

  it('logs bulk delete refreshSessions timeout and still completes redirect, selection clear, and toast', async () => {
    const target = session('delete-1');
    const timeout = dbTimeoutError();
    const pendingStates: Array<'archive' | 'delete' | null> = [];
    let selected = new Set([target.id]);
    let anchor: string | null = target.id;
    const navigate = vi.fn();
    const toastSuccess = vi.fn();
    const errorLog = vi.fn();
    const handleBulkDelete = loadSidebarCallback('handleBulkDelete', {
      bulkActionPending: null,
      selectedSessions: [target],
      isRemoteSessionWriteBlocked: () => false,
      toast: { warning: vi.fn(), success: toastSuccess, error: vi.fn() },
      t: (key: string) => key,
      handleClearSelection: vi.fn(),
      summarizeWorktreesForRemoval: vi.fn(async () => ({
        dirtyCount: 0,
        gitOperationCount: 0,
        unverifiedCount: 0,
      })),
      confirmDialog: vi.fn(async () => true),
      getVisibleSidebarSessionIds: () => [target.id],
      sidebarScrollRef: { current: null },
      setBulkActionPending: (next: 'archive' | 'delete' | null) => pendingStates.push(next),
      makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() },
      sessionService: {
        resolveStatusWriteTarget: vi.fn(async () => ({ kind: 'local' })),
        setStatus: vi.fn(async () => ({ ...target, status: 'deleted' })),
      },
      remoteProjectsStore: { applyPatch: vi.fn() },
      discardComposerDraft: vi.fn(),
      cleanupSessionLayoutPrefs: vi.fn(),
      window: {
        electronAPI: {
          cleanupSessionImages: vi.fn(async () => undefined),
        },
      },
      log: { warn: vi.fn(), error: errorLog },
      isRemoteSessionDeletionUnknown: () => false,
      refreshSessions: vi.fn(async () => {
        throw timeout;
      }),
      viewedSessionId: target.id,
      resolveSessionRemovalRedirect: vi.fn(async () => '/cc-agent/next-task'),
      canRedirectAfterDelete: () => true,
      navigate,
      setSelectedSessionIds: (updater: (prev: Set<string>) => Set<string>) => {
        selected = updater(selected);
      },
      setSelectionAnchorSessionId: (updater: (prev: string | null) => string | null) => {
        anchor = updater(anchor);
      },
    }) as () => Promise<void>;

    const unhandled = await captureUnhandledRejections(async () => {
      void handleBulkDelete();
    });

    expect(unhandled).toEqual([]);
    expect(errorLog).toHaveBeenCalledWith('[bulk session delete] refresh sessions failed', timeout);
    expect(navigate).toHaveBeenCalledWith('/cc-agent/next-task');
    expect(selected.size).toBe(0);
    expect(anchor).toBeNull();
    expect(toastSuccess).toHaveBeenCalledWith('ccAgent.sidebar.bulkSelection.deleted');
    expect(pendingStates).toEqual(['delete', null]);
  });

  it('leaves a deleted automation task even when the session list refresh times out', async () => {
    const timeout = dbTimeoutError();
    const navigate = vi.fn();
    const errorLog = vi.fn();
    const handleScheduleDeleted = loadSidebarCallback('handleScheduleDeleted', {
      refreshSessions: vi.fn(async () => { throw timeout; }),
      log: { error: errorLog },
      viewedSessionId: 'generated-1',
      navigate,
    }) as (result: { disposition: string; affectedSessionIds: string[] }) => Promise<void>;

    await handleScheduleDeleted({ disposition: 'keep', affectedSessionIds: [] });
    await handleScheduleDeleted({ disposition: 'delete', affectedSessionIds: ['generated-2'] });
    expect(navigate).not.toHaveBeenCalled();

    await handleScheduleDeleted({ disposition: 'delete', affectedSessionIds: ['generated-1'] });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent');
    expect(errorLog).toHaveBeenCalledWith('[schedule delete] refresh sessions failed', timeout);
  });

  it('keeps cached buckets subscribed to subsequent change notifications after useCCSessions and useCCSessionActions refreshSessions timeouts', async () => {
    const keep = session('keep-1');
    const created = session('created-after-timeout');
    mocks.list.mockResolvedValueOnce([keep]);
    await sessionsStore.ensureByFilter('active');

    const hookView = renderHook(() => ({
      sessionsHook: useCCSessions({ includeArchived: 'active' }),
      actions: useCCSessionActions('active'),
    }));

    const timeout = dbTimeoutError();
    mocks.list.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);
    await expect(hookView.result.current.sessionsHook.refreshSessions()).rejects.toBe(timeout);
    expect(sessionsStore.getByFilter('active')).toEqual([keep]);

    await expect(hookView.result.current.actions.refreshSessions()).rejects.toBe(timeout);
    expect(sessionsStore.getByFilter('active')).toEqual([keep]);

    mocks.list.mockResolvedValueOnce([created, keep]);
    act(() => emitRefresh());

    await waitFor(() => {
      expect(hookView.result.current.sessionsHook.sessions.map((item) => item.id)).toEqual([
        'created-after-timeout',
        'keep-1',
      ]);
    });
  });

  it('keeps real store cache alive for subsequent notifications when bulk archive, group archive, or bulk delete refreshSessions times out', async () => {
    const keep = session('keep-1');
    const target = session('target-1');
    const afterBulkArchive = session('after-bulk-archive');
    const afterGroupArchive = session('after-group-archive');
    const afterBulkDelete = session('after-bulk-delete');
    mocks.list.mockResolvedValueOnce([keep, target]);
    await sessionsStore.ensureByFilter('active');

    const timeout = dbTimeoutError();
    const navigate = vi.fn();

    const bulkView = renderHook(() => {
      const sessionsHook = useCCSessions({ includeArchived: 'active' });
      const [pending, setBulkActionPending] = useState<'archive' | 'delete' | null>(null);
      const [selected, setSelectedSessionIds] = useState(new Set([target.id]));
      const [, setAnchor] = useState<string | null>(target.id);
      const archive = useBulkSessionArchive({
        bulkActionPending: pending,
        selectedSessions: [target],
        runningSessionIds: new Set(),
        confirmDialog: mocks.confirm,
        patchLocal: sessionsHook.patchLocal,
        refreshSessions: sessionsHook.refreshSessions,
        viewedSessionId: target.id,
        navigate,
        setBulkActionPending,
        setSelectedSessionIds,
        setSelectionAnchorSessionId: setAnchor,
      });
      const groupArchive = useSessionGroupArchive({
        sessions: sessionsHook.sessions,
        status: 'active',
        runningSessionIds: new Set(),
        confirmDialog: mocks.confirm,
        refreshSessions: sessionsHook.refreshSessions,
        patchLocal: sessionsHook.patchLocal,
        viewedSessionId: keep.id,
        navigate,
      });
      return { sessionsHook, archive, groupArchive, selected };
    });

    mocks.list.mockRejectedValueOnce(timeout);
    await act(async () => {
      await bulkView.result.current.archive();
    });
    expect(bulkView.result.current.selected.size).toBe(0);
    expect(sessionsStore.getByFilter('active')?.map((item) => item.id)).toEqual(['keep-1']);

    mocks.list.mockResolvedValueOnce([afterBulkArchive, keep]);
    act(() => emitRefresh());
    await waitFor(() => {
      expect(bulkView.result.current.sessionsHook.sessions.map((item) => item.id)).toEqual([
        'after-bulk-archive',
        'keep-1',
      ]);
    });

    mocks.list.mockRejectedValueOnce(timeout);
    await act(async () => {
      await bulkView.result.current.groupArchive({
        kind: 'dialogue',
        sessions: [afterBulkArchive],
      });
    });
    expect(sessionsStore.getByFilter('active')?.map((item) => item.id)).toEqual(['keep-1']);

    mocks.list.mockResolvedValueOnce([afterGroupArchive, keep]);
    act(() => emitRefresh());
    await waitFor(() => {
      expect(bulkView.result.current.sessionsHook.sessions.map((item) => item.id)).toEqual([
        'after-group-archive',
        'keep-1',
      ]);
    });

    const handleBulkDelete = loadSidebarCallback('handleBulkDelete', {
      bulkActionPending: null,
      selectedSessions: [afterGroupArchive],
      isRemoteSessionWriteBlocked: () => false,
      toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() },
      t: (key: string) => key,
      handleClearSelection: vi.fn(),
      summarizeWorktreesForRemoval: vi.fn(async () => ({
        dirtyCount: 0,
        gitOperationCount: 0,
        unverifiedCount: 0,
      })),
      confirmDialog: vi.fn(async () => true),
      getVisibleSidebarSessionIds: () => [afterGroupArchive.id, keep.id],
      sidebarScrollRef: { current: null },
      setBulkActionPending: vi.fn(),
      makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() },
      sessionService: {
        resolveStatusWriteTarget: mocks.resolveStatusWriteTarget,
        setStatus: mocks.setStatus,
      },
      remoteProjectsStore: { applyPatch: vi.fn() },
      discardComposerDraft: vi.fn(),
      cleanupSessionLayoutPrefs: vi.fn(),
      window: {
        electronAPI: {
          cleanupSessionImages: vi.fn(async () => undefined),
        },
      },
      log: { warn: mocks.warn, error: mocks.error },
      isRemoteSessionDeletionUnknown: () => false,
      refreshSessions: bulkView.result.current.sessionsHook.refreshSessions,
      viewedSessionId: keep.id,
      resolveSessionRemovalRedirect: vi.fn(async () => '/cc-agent'),
      canRedirectAfterDelete: () => true,
      navigate,
      setSelectedSessionIds: vi.fn(),
      setSelectionAnchorSessionId: vi.fn(),
    }) as () => Promise<void>;

    mocks.list.mockRejectedValueOnce(timeout);
    await act(async () => {
      await handleBulkDelete();
    });
    expect(sessionsStore.getByFilter('active')?.map((item) => item.id)).toEqual([
      'after-group-archive',
      'keep-1',
    ]);

    mocks.list.mockResolvedValueOnce([afterBulkDelete, keep]);
    act(() => emitRefresh());
    await waitFor(() => {
      expect(bulkView.result.current.sessionsHook.sessions.map((item) => item.id)).toEqual([
        'after-bulk-delete',
        'keep-1',
      ]);
    });
  });
});
