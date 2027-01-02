import { callbacksFromSessionModule, loadSidebarCallback as callback } from './loadSidebarCallback';
import { pickSessionIdAfterRemoval } from '../lib/sessionRemovalNavigation';
import { describe, expect, it, vi } from 'vitest';
import { shouldKeepCompletedTaskActive } from '../lib/taskInboxCompletion';
import { loadActiveBoundScheduleNames } from '@/features/scheduler/lib/archiveScheduleWarning';
import {
  archivesWithoutWorktreeNotice,
  deleteWorktreeWarningKey,
  resetDirtyWorktreePreflightCache,
  resolveWorktreeRemovalPreflight,
} from '@/lib/worktreeRemovalWarning';

vi.mock('@/features/scheduler/lib/archiveScheduleWarning', () => ({
  loadActiveBoundScheduleNames: vi.fn(),
}));

const loadArchivePreparation = callbacksFromSessionModule('hooks/useConfirmTaskArchive.ts');
const loadInboxArchive = callbacksFromSessionModule('hooks/useInboxArchiveAction.ts');

function inboxArchiveBindings(bindings: Record<string, unknown>) {
  const prepareSessionArchive = loadArchivePreparation('prepareSessionArchive', bindings);
  const createInboxArchiveAction = loadInboxArchive('createInboxArchiveAction', {
    ...bindings,
    prepareSessionArchive,
    getDataOwnerGeneration: () => 1,
    isDataOwnerGenerationCurrent: () => true,
    canQueueOfflineSessionArchive: () => false,
    readInboxArchiveBindingState: bindings.readBindingActionState,
  });
  return {
    ...bindings,
    prepareSessionArchive,
    handleInboxArchive: createInboxArchiveAction({ ...bindings, confirmArchive: bindings.confirmTaskArchive }),
  };
}

function harness(result: unknown, reject = false, sharedTaskId: string | undefined = 'share') {
  const account = reject ? vi.fn().mockRejectedValue(result) : vi.fn().mockResolvedValue(result);
  const runSessionAction = vi.fn();
  const setConfirm = vi.fn();
  const toast = { error: vi.fn(), warning: vi.fn() };
  const session = { id: 'task', title: 'Release notes', deviceLinkDeviceId: 'device-1' };
  const archiveBlockedByRunning = vi.fn(() => false);
  const preflight = vi.fn(async (_id: string, _deviceId?: string | null): Promise<string> => 'clean');
  const confirmDialog = vi.fn(async () => true);
  const bindings = {
    window: { electronAPI: { sharedTask: { account } } },
    readBindingActionState: vi.fn().mockResolvedValue('unbound'),
    toast, t: (key: string) => key, sharedTaskErrorKey: () => 'sharedTask.retry',
    sessionsById: new Map([['task', session]]), sessionsByIdRef: { current: new Map([['task', session]]) },
    runningSessionIds: new Set(), attachedSessionIdsRef: { current: new Set() },
    loadActiveBoundScheduleNames: async () => new Map(),
    loadActiveBoundSchedules: async () => new Map(),
    isRemoteSessionWriteBlocked: () => false, resolveWorktreeRemovalPreflight: preflight,
    deleteWorktreeWarningKey, archivesWithoutWorktreeNotice,
    archiveBlockedByRunning, confirmTaskArchive: confirmDialog,
    viewedSessionIdRef: { current: 'other' }, viewedSessionId: 'other',
    resolveSessionRemovalRedirect: vi.fn(), unarchiveSession: vi.fn(),
    runSessionAction: async (id: string, action: string, options: { prepareArchive?: (isCurrent: () => boolean) => Promise<boolean> }) => {
      if (options.prepareArchive && !(await options.prepareArchive(() => true))) return;
      const { prepareArchive: _, ...confirmedOptions } = options;
      runSessionAction(id, action, confirmedOptions);
    }, setConfirm, CONFIRM_INITIAL: { open: false },
  };
  const actionBindings = inboxArchiveBindings(bindings);
  const closeOwnedSharedTask = callback('closeOwnedSharedTask', bindings);
  return {
    account, runSessionAction, toast, setConfirm, archiveBlockedByRunning, preflight, confirmDialog, session,
    archive: () => callback('handleActionClick', { ...actionBindings, closeOwnedSharedTask })('task', 'archive', sharedTaskId),
    requestDelete: () => callback('handleActionClick', { ...actionBindings, closeOwnedSharedTask })('task', 'delete', sharedTaskId),
    confirm: (action: string) => callback('handleConfirm', { ...bindings, closeOwnedSharedTask,
      confirm: { sessionId: 'task', action, sharedTaskId },
    })(),
  };
}

describe('sidebar shared-task archive/delete guard', () => {
  it.each(['clean', 'dirty', 'unknown'])('preserves sharing when a task starts during %s preflight or confirmation', async (preflight) => {
    const h = harness({ closed: ['share'] });
    const pending = deferred<string>();
    h.preflight.mockReturnValueOnce(pending.promise);
    const archive = h.archive();
    await vi.waitFor(() => expect(h.preflight).toHaveBeenCalled());
    if (preflight === 'clean') h.archiveBlockedByRunning.mockReturnValue(true);
    else h.confirmDialog.mockImplementationOnce(async () => {
      h.archiveBlockedByRunning.mockReturnValue(true);
      return true;
    });
    pending.resolve(preflight);
    await archive;
    if (preflight !== 'clean') {
      expect(h.confirmDialog).toHaveBeenCalledOnce();
    }
    expect(h.archiveBlockedByRunning).toHaveBeenLastCalledWith('task', 'device-1');
    expect(h.account).not.toHaveBeenCalled();
    expect(h.runSessionAction).not.toHaveBeenCalled();
  });
  it('keeps confirmed deletion independent from the archive running guard', async () => {
    const h = harness({ closed: ['share'] });
    h.archiveBlockedByRunning.mockReturnValue(true);
    await h.confirm('delete');
    expect(h.archiveBlockedByRunning).not.toHaveBeenCalled();
    expect(h.account).toHaveBeenCalledOnce();
    expect(h.runSessionAction).toHaveBeenCalledWith('task', 'delete', expect.anything());
  });
  it.each(['archive', 'confirmed-archive', 'delete'])('blocks %s on a resolved close failure', async (action) => {
    const h = harness({ closed: [], failed: [{ sharedTaskId: 'share' }] });
    if (action === 'delete') await h.confirm('delete');
    else {
      if (action === 'confirmed-archive') h.preflight.mockResolvedValueOnce('dirty');
      await h.archive();
    }
    expect(h.runSessionAction).not.toHaveBeenCalled();
    expect(h.setConfirm).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('sharedTask.closeFailedToast');
  });
  it.each([undefined, {}, { closed: ['other'], failed: [] }])('fails closed for an invalid or unrelated result %j', async (result) => {
    const h = harness(result);
    await h.archive();
    expect(h.runSessionAction).not.toHaveBeenCalled();
  });
  it('blocks both paths when close rejects', async () => {
    const h = harness(new Error('offline'), true);
    await h.archive(); await h.confirm('delete');
    expect(h.runSessionAction).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('sharedTask.retry');
  });
  it('allows archive and confirmed delete only after the requested share closes', async () => {
    const h = harness({ closed: ['share'], failed: [] });
    await h.archive(); await h.confirm('delete');
    expect(h.account).toHaveBeenCalledWith({ action: 'close', sharedTaskId: 'share' });
    expect(h.runSessionAction.mock.calls.map((call) => call[1])).toEqual(['archive', 'delete']);
    expect(h.toast.error).not.toHaveBeenCalled();
  });
  it('does not close any share for an ordinary task', async () => {
    const h = harness(undefined, false, '');
    await h.archive(); await h.confirm('delete');
    expect(h.account).not.toHaveBeenCalled();
    expect(h.runSessionAction).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['clean', null],
    ['dirty', 'ccAgent.sidebar.confirmDelete.dirtyWorktreeWarning'],
    ['git-operation', 'ccAgent.sidebar.confirmDelete.gitOperationWorktreeWarning'],
    ['timed-out', 'ccAgent.sidebar.confirmDelete.unknownWorktreeWarning'],
    ['unknown', 'ccAgent.sidebar.confirmDelete.unknownWorktreeWarning'],
  ] as const)(
    'always opens the delete confirm dialog with the honest warning key for %s preflight',
    async (preflightState, expectedWarningKey) => {
      const h = harness(undefined, false, '');
      h.preflight.mockResolvedValueOnce(preflightState);
      await h.requestDelete();
      expect(h.preflight).toHaveBeenCalledWith('task', 'device-1');
      expect(h.setConfirm).toHaveBeenCalledWith({
        open: true,
        sessionId: 'task',
        action: 'delete',
        worktreeWarningKey: expectedWarningKey,
      });
      expect(h.runSessionAction).not.toHaveBeenCalled();
    },
  );
  it.each([null, undefined, {}])(
    'requires archive confirmation instead of silently archiving when remote removal-preview returns %j',
    async (malformedPreview) => {
      resetDirtyWorktreePreflightCache();
      const invoke = vi.fn().mockResolvedValueOnce(malformedPreview);
      vi.stubGlobal('window', {
        electronAPI: {
          worktreeRemovalPreview: vi.fn(),
          deviceLink: { invoke },
        },
      });
      try {
        const h = harness(undefined, false, '');
        h.preflight.mockImplementation((id: string, deviceId?: string | null) =>
          resolveWorktreeRemovalPreflight(id, deviceId),
        );
        h.confirmDialog.mockResolvedValueOnce(false);
        await h.archive();
        expect(invoke).toHaveBeenCalledWith('device-1', 'worktree:removal-preview', ['task']);
        expect(h.confirmDialog).toHaveBeenCalledWith('unknown', [], { session: h.session });
        expect(h.runSessionAction).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        resetDirtyWorktreePreflightCache();
      }
    },
  );
});

describe('sidebar inbox Done with a bound automation', () => {
  function done(names: Map<string, string[]>, current = true, rows = ['before', 'task', 'after'], remaining = rows) {
    const runSessionAction = vi.fn(async (_id: string, _action: string): Promise<boolean> => true);
    const handleSessionClick = vi.fn();
    const navigate = vi.fn();
    const makeGenericNewMakerRouteState = vi.fn(() => ({ workspacePrompt: 'generic', restoreLastCreatedWorkspace: true }));
    const markSessionsRead = vi.fn(async () => true);
    const markCompletedTaskHandled = vi.fn(async (_id: string, _session: unknown) => true);
    const toast = { warning: vi.fn(), error: vi.fn() };
    const session = { id: 'task', deviceLinkDeviceId: undefined, pinnedAt: null as string | null };
    const settleMarkedRead = vi.fn();
    const inboxCompletionSettlement = { settleMarkedRead };
    const targets = (ids: string[]) => new Map<string, { sessionId: string }>(
      ids.map(id => [`session:${id}`, { sessionId: id }] as const),
    );
    const handler = callback('handleActionClick', {
      readBindingActionState: vi.fn().mockResolvedValue('unbound'),
      toast, t: (key: string) => key,
      sessionsByIdRef: { current: new Map([['task', session]]) }, attachedSessionIdsRef: { current: new Set() },
      isRemoteSessionWriteBlocked: () => false, archiveBlockedByRunning: () => false,
      shouldKeepCompletedTaskActive, markSessionsRead, markCompletedTaskHandled,
      viewedSessionIdRef: { current: 'task' }, handleSessionClick, navigate, pickSessionIdAfterRemoval, makeGenericNewMakerRouteState,
      sidebarScrollRef: { current: { querySelector: () => ({ isConnected: true }) } },
      getVisibleInboxTargets: vi.fn(() => targets(remaining)).mockReturnValueOnce(targets(rows)),
      isSessionRemovalRouteCurrent: () => current,
      runSessionAction: (id: string, action: string) => runSessionAction(id, action),
    });
    return { session, run: (fromPartner = false) => {
      vi.mocked(loadActiveBoundScheduleNames).mockResolvedValue(names);
      return fromPartner
        ? callback('handlePartnerTaskComplete', { handleActionClick: handler, inboxCompletionSettlement, activeSessionIdRef: { current: 'task' } })(session)
        : handler('task', 'complete');
    }, runSessionAction, markSessionsRead, markCompletedTaskHandled, toast, handleSessionClick, navigate, settleMarkedRead };
  }
  it('marks the task read and keeps it when an active automation is bound', async () => {
    const h = done(new Map([['task', ['Nightly check']]]));
    expect(await h.run()).toBe('marked-read');
    expect(h.markSessionsRead).toHaveBeenCalledWith(['task'], undefined, { announce: false });
    expect(h.markCompletedTaskHandled).toHaveBeenCalledWith('task', h.session);
    expect(h.runSessionAction).not.toHaveBeenCalled();
    expect(h.handleSessionClick).toHaveBeenCalledWith('after');
  });
  it('keeps Done pending and reports it when the handled time could not be recorded', async () => {
    const h = done(new Map([['task', ['PR follow-up']]]));
    h.markCompletedTaskHandled.mockResolvedValue(false);
    expect(await h.run()).toBeUndefined();
    expect(h.markSessionsRead).toHaveBeenCalledOnce();
    expect(h.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.inbox.completeFailed');
    expect(h.runSessionAction).not.toHaveBeenCalled();
    expect(h.handleSessionClick).not.toHaveBeenCalled();
  });
  it('keeps an individually pinned task active when Done is clicked without a bound automation', async () => {
    const h = done(new Map());
    h.session.pinnedAt = '2026-11-25T00:00:00Z';
    expect(await h.run()).toBe('marked-read');
    expect(h.markSessionsRead).toHaveBeenCalledOnce();
    expect(h.runSessionAction).not.toHaveBeenCalled();
  });
  it('keeps Done pending if the owner could not mark the run read', async () => {
    const h = done(new Map([['task', ['PR follow-up']]]));
    h.markSessionsRead.mockResolvedValue(false);
    expect(await h.run()).toBeUndefined();
    expect(h.runSessionAction).not.toHaveBeenCalled();
  });
  it('archives when no active automation is bound', async () => {
    const h = done(new Map());
    await h.run();
    expect(h.markSessionsRead).not.toHaveBeenCalled();
    expect(h.runSessionAction).toHaveBeenCalledWith('task', 'archive');
    expect(h.handleSessionClick).toHaveBeenCalledWith('after');
  });
  it('completes a partner task without advancing the unrelated main inbox', async () => {
    const ordinary = done(new Map());
    expect(await ordinary.run(true)).toBe('handled');
    expect(ordinary.runSessionAction).toHaveBeenCalledWith('task', 'archive');
    expect(ordinary.handleSessionClick).not.toHaveBeenCalled();
    expect(ordinary.navigate).not.toHaveBeenCalled();
    expect(ordinary.settleMarkedRead).not.toHaveBeenCalled();

    const scheduled = done(new Map([['task', ['Follow-up']]]));
    expect(await scheduled.run(true)).toBe('marked-read');
    expect(scheduled.markCompletedTaskHandled).toHaveBeenCalledWith('task', scheduled.session);
    expect(scheduled.runSessionAction).not.toHaveBeenCalled();
    expect(scheduled.handleSessionClick).not.toHaveBeenCalled();
    expect(scheduled.navigate).not.toHaveBeenCalled();
    expect(scheduled.settleMarkedRead).toHaveBeenCalledExactlyOnceWith(scheduled.session, 'task');

    const blocked = done(new Map([['task', ['Follow-up']]]));
    blocked.markCompletedTaskHandled.mockResolvedValue(false);
    expect(await blocked.run(true)).toBeUndefined();
    expect(blocked.settleMarkedRead).not.toHaveBeenCalled();
  });
  it('selects the preceding task at the end and clears the detail when the queue is empty', async () => {
    const last = done(new Map(), true, ['before', 'task']);
    await last.run();
    expect(last.handleSessionClick).toHaveBeenCalledWith('before');
    const only = done(new Map(), true, ['task']);
    await only.run();
    expect(only.navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: { workspacePrompt: 'generic', restoreLastCreatedWorkspace: true },
    });
  });
  it('skips another completed row and advances past the previous display limit', async () => {
    const h = done(new Map(), true, ['before', 'task', 'busy'], ['before', 'revealed']);
    await h.run();
    expect(h.handleSessionClick).toHaveBeenCalledWith('revealed');
  });
  it('keeps the selection on cancellation or an intervening navigation', async () => {
    const cancelled = done(new Map());
    cancelled.runSessionAction.mockResolvedValue(false);
    await cancelled.run();
    expect(cancelled.handleSessionClick).not.toHaveBeenCalled();
    expect(cancelled.navigate).not.toHaveBeenCalled();
    const unread = done(new Map([['task', ['Follow-up']]]));
    unread.markSessionsRead.mockResolvedValue(false);
    await unread.run();
    expect(unread.handleSessionClick).not.toHaveBeenCalled();
    const moved = done(new Map(), false);
    await moved.run();
    expect(moved.handleSessionClick).not.toHaveBeenCalled();
    expect(moved.navigate).not.toHaveBeenCalled();
  });
});

describe('explicit read of a remote automation result', () => {
  const loadRead = callbacksFromSessionModule('hooks/useMarkSessionsRead.ts');
  const readCallback = (bindings: Record<string, unknown>) => loadRead('markSessionsRead', {
    ...bindings, markSessionsReadAndSync: loadRead('markSessionsReadAndSync', bindings),
  });
  it('keeps a newer account generation’s reminder when an earlier local acknowledgement arrives', async () => {
    const waiting = deferred<{ processed: string[]; failed: string[] }>();
    const dismissPendingAlerts = vi.fn(() => waiting.promise);
    const clearSessionAttentionMany = vi.fn();
    const refreshPendingAlerts = vi.fn();
    const invalidateSessionScrollBookmark = vi.fn();
    const original = { dataOwnerId: 'alice', generation: 1 };
    let current = original;
    const read = readCallback({
      getDataOwnerGeneration: () => current,
      isDataOwnerGenerationCurrent: (stamp: typeof original) => stamp.generation === current.generation
        && stamp.dataOwnerId === current.dataOwnerId,
      window: { electronAPI: { localDb: { sessions: { dismissPendingAlerts } } } },
      clearSessionAttentionMany, refreshPendingAlerts, invalidateSessionScrollBookmark,
      invalidateLocalSessionReadFlight: vi.fn(), getPublishedAutomationScheduleSessionIndex: () => new Map(),
    });
    const action = read(['same-task'], undefined, { announce: true });
    expect(dismissPendingAlerts).toHaveBeenCalledWith(['same-task'], { dataOwnerId: 'alice', ownerGeneration: 1 });
    current = { dataOwnerId: 'bob', generation: 2 };
    current = { dataOwnerId: 'alice', generation: 3 };
    waiting.resolve({ processed: ['same-task'], failed: [] });
    expect(await action).toBe(false);
    expect(clearSessionAttentionMany).toHaveBeenCalledTimes(1);
    expect(refreshPendingAlerts).not.toHaveBeenCalled();
    expect(invalidateSessionScrollBookmark).not.toHaveBeenCalled();
  });

  function remoteRead(announce = false) {
    const remoteIndex = new Map([
      ['task', { unreadRunIds: ['current-run'] }],
      ['other', { unreadRunIds: ['unrelated-run'] }],
    ]);
    const readAndSyncRemoteScheduleIndex = vi.fn().mockResolvedValue({ status: 'ok', index: remoteIndex });
    const markScheduleRunsReadAndSync = vi.fn().mockResolvedValue({ processed: ['current-run'], failed: [] });
    const formatScheduleReadSyncError = vi.fn(
      (t: (key: string) => string, res: { refreshResult?: string; firstError?: string; failed: string[] }) =>
        res.refreshResult === 'superseded'
          ? t('ccAgent.layout.markAllReadRefreshReason.superseded')
          : res.refreshResult === 'gave-up'
            ? t('ccAgent.layout.markAllReadRefreshReason.gaveUp')
            : res.refreshResult === 'revoked'
              ? t('ccAgent.layout.markAllReadRefreshReason.revoked')
              : (res.firstError ?? String(res.failed.length)),
    );
    const invalidateSessionScrollBookmark = vi.fn();
    const toast = { error: vi.fn(), success: vi.fn() };
    const log = { warn: vi.fn() };
    const read = readCallback({
      clearSessionAttentionMany: vi.fn(),
      invalidateSessionScrollBookmark,
      readAndSyncRemoteScheduleIndex,
      markScheduleRunsReadAndSync,
      formatScheduleReadSyncError,
      remoteProjectsStore: { getSessionScheduleInfo: () => undefined },
      getPublishedAutomationScheduleSessionIndex: () => new Map([['task', { unreadRunIds: ['local-run'] }]]),
      toast,
      log,
      t: (key: string, params?: Record<string, unknown>) =>
        params?.error !== undefined ? `${key}:${String(params.error)}` : key,
    });
    return {
      read: () => read(['task'], 'studio', { announce }),
      readAndSyncRemoteScheduleIndex,
      markScheduleRunsReadAndSync,
      formatScheduleReadSyncError,
      invalidateSessionScrollBookmark,
      toast,
      log,
    };
  }
  it('reads the owner snapshot when the completion arrives before the mirrored run', async () => {
    const h = remoteRead();
    expect(await h.read()).toBe(true);
    expect(h.invalidateSessionScrollBookmark).toHaveBeenCalledWith('task', 'studio');
    expect(h.readAndSyncRemoteScheduleIndex).toHaveBeenCalledWith('studio');
    expect(h.markScheduleRunsReadAndSync).toHaveBeenCalledWith(['current-run'], 'studio');
  });
  it('returns a failed write to the Done action with the Done failure toast', async () => {
    const h = remoteRead();
    h.markScheduleRunsReadAndSync.mockResolvedValueOnce({ processed: [], failed: ['current-run'], firstError: 'offline' });
    expect(await h.read()).toBe(false);
    expect(h.invalidateSessionScrollBookmark).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.inbox.completeFailed');
  });
  it('does not settle Done when the mirror sync is superseded on a no-op', async () => {
    const h = remoteRead();
    h.readAndSyncRemoteScheduleIndex.mockResolvedValueOnce({ status: 'superseded' });
    expect(await h.read()).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.inbox.completeFailed');
    expect(h.markScheduleRunsReadAndSync).not.toHaveBeenCalled();
  });
  it('settles a no-op in one synced index read when another device already read the run', async () => {
    const h = remoteRead();
    h.readAndSyncRemoteScheduleIndex.mockResolvedValueOnce({ status: 'ok', index: new Map() });
    expect(await h.read()).toBe(true);
    expect(h.readAndSyncRemoteScheduleIndex).toHaveBeenCalledExactlyOnceWith('studio');
    expect(h.markScheduleRunsReadAndSync).not.toHaveBeenCalled();
    expect(h.invalidateSessionScrollBookmark).toHaveBeenCalledWith('task', 'studio');
  });
  it('formats localized refresh reasons for explicit mark-all-read instead of leaking raw superseded', async () => {
    const h = remoteRead(true);
    h.markScheduleRunsReadAndSync.mockResolvedValueOnce({
      processed: ['current-run'],
      failed: [],
      firstError: 'Remote schedule refresh: superseded',
      refreshResult: 'superseded',
    });
    expect(await h.read()).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith(
      'ccAgent.layout.markAllReadFailed:ccAgent.layout.markAllReadRefreshReason.superseded',
    );
  });
  it('reports an unavailable owner index without acknowledging the action', async () => {
    const h = remoteRead();
    h.readAndSyncRemoteScheduleIndex.mockRejectedValueOnce(new Error('offline'));
    expect(await h.read()).toBe(false);
    expect(h.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.inbox.completeFailed');
    expect(h.markScheduleRunsReadAndSync).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('archive preserves the current task until preflight and confirmation finish', () => {
  const entrypoints = [
    { name: 'sidebar', file: 'CCAgentSidebarUpper.tsx', handler: 'handleActionClick' },
    { name: 'header', file: 'SessionContentHeader.tsx', handler: 'handleArchive' },
    { name: 'hardware shortcut', file: 'lib/sessionHardwareTaskActions.ts', handler: 'archive' },
  ];

  function archiveHarness(entry: typeof entrypoints[number], scheduleNames: string[] = []) {
    const entryCallback = callbacksFromSessionModule(entry.file);
    const preflight = deferred<'clean' | 'dirty' | 'unknown' | 'timed-out'>();
    const decision = deferred<boolean>();
    const session = { id: 'task', title: 'Release notes', deviceLinkDeviceId: 'device-1', pinnedAt: null as string | null, imInboxBound: false };
    let selectedTask: string | null = 'task';
    let rowVisible = true;
    const leaveTask = () => { selectedTask = null; rowVisible = false; };
    const beginRemoteArchive = vi.fn(leaveTask);
    const runSessionAction = vi.fn((..._args: unknown[]) => leaveTask());
    const setConfirm = vi.fn();
    const confirmDialog = vi.fn(() => decision.promise);
    const resolvePreflight = vi.fn(() => preflight.promise);
    const attachment = vi.fn(async (): Promise<'unbound' | 'unavailable' | 'attached'> => 'unbound');
    const schedules = vi.fn(async () =>
      new Map(
        scheduleNames.length > 0
          ? [['task', scheduleNames.map((name) => ({ id: name, name, deviceId: 'device-1', deletable: true }))]]
          : [],
      ));
    const bindings = {
      readBindingActionState: attachment,
      toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn() }, t: (key: string) => key,
      sessionsById: new Map([['task', session]]), sessionsByIdRef: { current: new Map([['task', session]]) },
      runningSessionIds: new Set(), attachedSessionIdsRef: { current: new Set() },
      isRemoteSessionWriteBlocked: () => false, remoteWritesBlocked: false,
      previewOnly: false, isUnlandedCreationPreview: () => false,
      resolveWorktreeRemovalPreflight: resolvePreflight,
      archivesWithoutWorktreeNotice,
      loadActiveBoundScheduleNames: async () => new Map(scheduleNames.length > 0 ? [['task', scheduleNames]] : []),
      shouldKeepCompletedTaskActive,
      markSessionsRead: vi.fn(async () => true),
      markCompletedTaskHandled: vi.fn(async () => true),
      loadActiveBoundSchedules: schedules,
      confirmTaskArchive: confirmDialog,
      viewedSessionIdRef: { current: 'task' }, viewedSessionId: 'task',
      resolveSessionRemovalRedirect: vi.fn(), unarchiveSession: vi.fn(),
      runSessionAction: async (id: string, action: string, options: { prepareArchive?: (isCurrent: () => boolean) => Promise<boolean> }) => {
        rowVisible = false;
        if (options.prepareArchive && !(await options.prepareArchive(() => true))) {
          rowVisible = true;
          return false;
        }
        const { prepareArchive: _, ...confirmedOptions } = options;
        runSessionAction(id, action, confirmedOptions);
        return true;
      }, setConfirm, CONFIRM_INITIAL: { open: false },
      beginRemoteArchive, cancelRemoteArchive: vi.fn(),
      closeOwnedSharedTask: async () => true,
      archiveBlockedByRunning: () => false,
      confirm: { sessionId: 'task', action: 'archive' },
      session, sessionId: session.id, deviceLinkDeviceId: session.deviceLinkDeviceId, orcaRole: undefined,
      confirmDialog,
      taskListMode: 'inbox',
    };
    return {
      preflight, resolvePreflight, decision, runSessionAction, beginRemoteArchive, confirmDialog,
      attachment, schedules,
      selected: () => selectedTask, visible: () => rowVisible,
      session, markSessionsRead: bindings.markSessionsRead, markCompletedTaskHandled: bindings.markCompletedTaskHandled,
      archive: () => entry.name === 'header'
        ? entryCallback(entry.handler, inboxArchiveBindings(bindings))()
        : entryCallback(entry.handler, inboxArchiveBindings(bindings))('task', 'archive'),
      completeInHeader: async () => {
        vi.mocked(loadActiveBoundScheduleNames).mockResolvedValue(new Map(
          scheduleNames.length ? [['task', scheduleNames]] : [],
        ));
        const handleArchive = vi.fn(entryCallback(entry.handler, inboxArchiveBindings(bindings)));
        const listener = entryCallback('unsubFallback', {
          sharedGuest: false, isArchived: false, isEmpty: false, isInboxWorking: false, taskListMode: 'inbox', handleArchive,
        });
        expect(listener({ type: 'archive-or-complete-task' })).toBe(true);
        expect(handleArchive).toHaveBeenCalledWith('complete');
        await handleArchive.mock.results[0]?.value;
      },
      completeInHeaderWhileWorking: () => {
        const handleArchive = vi.fn();
        const listener = entryCallback('unsubFallback', {
          sharedGuest: false, isArchived: false, isEmpty: false, isInboxWorking: true, taskListMode: 'inbox', handleArchive,
        });
        expect(listener({ type: 'archive-or-complete-task' })).toBe(false);
        expect(handleArchive).not.toHaveBeenCalled();
      },
      finish: async (confirmed: boolean) => { decision.resolve(confirmed); },
    };
  }

  it.each(['pinned', 'automation', 'bound IM'])('keeps a %s task active when completing through the window header', async (kind) => {
    const h = archiveHarness(entrypoints[1]!, kind === 'automation' ? ['Nightly check'] : []);
    if (kind === 'pinned') h.session.pinnedAt = '2026-12-01';
    if (kind === 'bound IM') h.session.imInboxBound = true;
    await h.completeInHeader();
    expect(h.markCompletedTaskHandled).toHaveBeenCalledWith('task', h.session);
    expect(h.markSessionsRead).toHaveBeenCalledWith(['task'], 'device-1', { announce: false });
    expect(h.resolvePreflight).not.toHaveBeenCalled();
    expect(h.runSessionAction).not.toHaveBeenCalled();
  });

  it('still requires the worktree decision for a normal task completed through the window header', async () => {
    const h = archiveHarness(entrypoints[1]!);
    const completing = h.completeInHeader();
    await vi.waitFor(() => expect(h.resolvePreflight).toHaveBeenCalledOnce());
    h.preflight.resolve('dirty');
    await vi.waitFor(() => expect(h.confirmDialog).toHaveBeenCalledWith('dirty', [], { session: h.session }));
    await h.finish(false);
    await completing;
    expect(h.markSessionsRead).not.toHaveBeenCalled();
    expect(h.runSessionAction).not.toHaveBeenCalled();
  });

  it('ignores archive-or-complete-task in the window header while the task is in Inbox Working', () => {
    const h = archiveHarness(entrypoints[1]!);
    h.completeInHeaderWhileWorking();
  });

  it('sidebar samples the worktree after attachment and schedule lookup settle', async () => {
    const h = archiveHarness(entrypoints[0]!);
    const attachment = deferred<'unbound'>();
    const schedules = deferred<Map<string, { id: string; name: string; deviceId: string; deletable: boolean }[]>>();
    h.attachment.mockReturnValueOnce(attachment.promise);
    h.schedules.mockReturnValueOnce(schedules.promise);
    const pending = h.archive();
    expect(h.attachment).toHaveBeenCalled();
    expect(h.resolvePreflight).not.toHaveBeenCalled();
    attachment.resolve('unbound');
    await vi.waitFor(() => expect(h.schedules).toHaveBeenCalled());
    expect(h.resolvePreflight).not.toHaveBeenCalled();
    schedules.resolve(new Map());
    await vi.waitFor(() => expect(h.resolvePreflight).toHaveBeenCalled());
    h.preflight.resolve('clean');
    await pending;
    expect(h.confirmDialog).not.toHaveBeenCalled();
    expect(h.runSessionAction).toHaveBeenCalledWith('task', 'archive', { activeSessionId: 'task' });
  });

  for (const entry of entrypoints) {
    it.each(['clean', 'dirty', 'unknown'] as const)(entry.name + ' keeps selection during %s preflight and cancellation', async (preflight) => {
      const h = archiveHarness(entry);
      const pending = h.archive();
      await vi.waitFor(() => {
        expect(h.resolvePreflight).toHaveBeenCalledWith('task', 'device-1');
        expect(h.selected()).toBe('task');
        expect(h.visible()).toBe(false);
        expect(h.beginRemoteArchive).not.toHaveBeenCalled();
        expect(h.runSessionAction).not.toHaveBeenCalled();
      });
      h.preflight.resolve(preflight);
      if (preflight !== 'clean') {
        await vi.waitFor(() => {
          expect(h.confirmDialog).toHaveBeenCalled();
        });
        expect(h.confirmDialog).toHaveBeenCalledWith(preflight, [], { session: h.session });
        expect(h.selected()).toBe('task');
        expect(h.visible()).toBe(false);
        expect(h.runSessionAction).not.toHaveBeenCalled();
        await h.finish(false);
      }
      await pending;
      expect(h.beginRemoteArchive).not.toHaveBeenCalled();
      if (preflight === 'clean') {
        expect(h.runSessionAction).toHaveBeenCalledWith('task', 'archive', { activeSessionId: 'task' });
        expect(h.selected()).toBeNull();
      } else {
        expect(h.runSessionAction).not.toHaveBeenCalled();
        expect(h.selected()).toBe('task');
        expect(h.visible()).toBe(true);
      }
    });

    it.each(['dirty', 'unknown'] as const)(entry.name + ' archives only after confirming %s', async (preflight) => {
      const h = archiveHarness(entry);
      const pending = h.archive();
      h.preflight.resolve(preflight);
      await vi.waitFor(() => {
        expect(h.confirmDialog).toHaveBeenCalled();
      });
      expect(h.selected()).toBe('task');
      expect(h.visible()).toBe(false);
      expect(h.runSessionAction).not.toHaveBeenCalled();
      await h.finish(true);
      await pending;
      expect(h.runSessionAction).toHaveBeenCalledTimes(1);
      expect(h.runSessionAction).toHaveBeenCalledWith('task', 'archive', expect.objectContaining({ activeSessionId: 'task' }));
      expect(h.selected()).toBeNull();
      expect(h.visible()).toBe(false);
    });

    it(entry.name + ' archives without a prompt when the worktree check timed out, since recycling keeps the work', async () => {
      const h = archiveHarness(entry);
      const pending = h.archive();
      h.preflight.resolve('timed-out');
      await pending;
      expect(h.confirmDialog).not.toHaveBeenCalled();
      expect(h.runSessionAction).toHaveBeenCalledWith('task', 'archive', { activeSessionId: 'task' });
      expect(h.selected()).toBeNull();
    });

    it(entry.name + ' confirms a timed-out archive only for its active automation', async () => {
      const h = archiveHarness(entry, ['Daily report']);
      const pending = h.archive();
      h.preflight.resolve('timed-out');
      await vi.waitFor(() => {
        expect(h.confirmDialog).toHaveBeenCalled();
      });
      expect(h.confirmDialog).toHaveBeenCalledWith('timed-out', [
        { id: 'Daily report', name: 'Daily report', deviceId: 'device-1', deletable: true },
      ], { session: h.session });
      await h.finish(false);
      await pending;
      expect(h.runSessionAction).not.toHaveBeenCalled();
    });

    it(entry.name + ' confirms a clean archive when the task has an active automation', async () => {
      const h = archiveHarness(entry, ['Daily report']);
      const pending = h.archive();
      h.preflight.resolve('clean');
      await vi.waitFor(() => {
        expect(h.confirmDialog).toHaveBeenCalled();
      });
      expect(h.confirmDialog).toHaveBeenCalledWith('clean', [
        { id: 'Daily report', name: 'Daily report', deviceId: 'device-1', deletable: true },
      ], { session: h.session });
      expect(h.visible()).toBe(false);
      expect(h.runSessionAction).not.toHaveBeenCalled();
      await h.finish(false);
      await pending;
      expect(h.runSessionAction).not.toHaveBeenCalled();
      expect(h.selected()).toBe('task');
    });
  }
});
