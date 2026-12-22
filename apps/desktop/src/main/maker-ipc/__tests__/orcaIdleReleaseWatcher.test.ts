import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';

import {
  createOrcaIdleReleaseWatcher,
  createOrcaIdleRuntimeClose,
  ORCA_IDLE_RELEASE_STATUSES,
  type OrcaIdleReleaseCandidate,
  type OrcaIdleReleaseWatcherDeps,
} from '../orcaIdleReleaseWatcher';

function createCandidate(
  overrides: Partial<OrcaIdleReleaseCandidate> = {},
): OrcaIdleReleaseCandidate {
  return {
    id: 'worker-1',
    sessionId: 'worker-session-1',
    leadSessionId: 'lead-1',
    status: 'done',
    idleSince: null,
    updatedAt: 1,
    lastActiveAt: 1,
    ...overrides,
  };
}

function createDeps(overrides: Partial<OrcaIdleReleaseWatcherDeps> = {}) {
  const session = {
    sdkSessionId: 'native-1',
    remoteHostId: null as string | null,
    getStatus: vi.fn(() => 'active'),
    hasStartedClosing: vi.fn(() => false),
    isTurnRunning: vi.fn(() => false),
    getTurnGeneration: vi.fn(() => 1),
    hasLiveBackgroundWork: vi.fn(async () => false),
    listBackgroundTasks: vi.fn((): readonly unknown[] => []),
    countPendingWakeContinuations: vi.fn(() => 0),
    canResumeAfterClose: vi.fn(() => true),
    manageAsyncUserQuestions: vi.fn((): ReturnType<Session['manageAsyncUserQuestions']> => ({ questions: [] })),
  };
  const deps: OrcaIdleReleaseWatcherDeps = {
    readIdleReleaseMinutes: vi.fn(() => 1),
    listCandidates: vi.fn(async () => [createCandidate()]),
    readCandidate: vi.fn(async (workerId: string) => {
      const listed = await vi.mocked(deps.listCandidates).getMockImplementation()?.(Number.POSITIVE_INFINITY);
      return listed?.find((candidate) => candidate.id === workerId) ?? null;
    }),
    getSession: vi.fn(() => session),
    withSessionLock: vi.fn(async (_sessionId, task) => task()),
    hasPendingInput: vi.fn(async () => false),
    isHostBusy: vi.fn(() => false),
    markReleased: vi.fn(async () => true),
    touchWorker: vi.fn(async () => undefined),
    closeSession: vi.fn(async () => true),
    broadcastWorkerChanged: vi.fn(),
    now: vi.fn(() => 120_000),
    timer: { setInterval, clearInterval },
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
    ...overrides,
  };
  return { deps, session, watcher: createOrcaIdleReleaseWatcher(deps, 25) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createOrcaIdleReleaseWatcher', () => {
  it.each(['watcher', 'acknowledgement'] as const)('retries teardown failed by %s without affecting a replacement', async (origin) => {
    let closing = origin === 'acknowledgement';
    const original = { getStatus: () => 'error', hasStartedClosing: () => closing } as Session;
    const replacement = { getStatus: () => 'error', hasStartedClosing: () => false } as Session;
    const getSession = vi.fn(() => original);
    const closeSessionIfCurrent = vi.fn().mockResolvedValueOnce('closed').mockResolvedValue(undefined);
    if (origin === 'watcher') closeSessionIfCurrent.mockReset().mockImplementationOnce(async () => {
      closing = true;
      throw new Error('exit failed');
    }).mockResolvedValueOnce('closed').mockResolvedValue(undefined);
    const suppressed: string[] = [];
    const withCloseSuppressed = async <T,>(sessionId: string, task: () => Promise<T>) => {
      suppressed.push(sessionId);
      return await task();
    };
    const close = createOrcaIdleRuntimeClose({ getSession, closeSessionIfCurrent }, withCloseSuppressed);
    if (origin === 'watcher') {
      await expect(close('worker-session-1')).rejects.toThrow('exit failed');
      expect(closeSessionIfCurrent).toHaveBeenLastCalledWith(original, 'runtime-refresh', { onlyIfIdle: true });
    }
    await expect(close('worker-session-1')).resolves.toBe(true);
    expect(closeSessionIfCurrent).toHaveBeenLastCalledWith(original, 'runtime-refresh');
    getSession.mockReturnValue(replacement);
    await expect(close('worker-session-1')).resolves.toBe(false);
    expect(closeSessionIfCurrent).toHaveBeenLastCalledWith(replacement, 'runtime-refresh', { onlyIfIdle: true });
    expect(suppressed).toEqual(origin === 'watcher'
      ? ['worker-session-1', 'worker-session-1']
      : ['worker-session-1']);
  });

  it('closes the idle runtime as a transient refresh so task attachments, worktree and plugin budget survive', async () => {
    const session = { getStatus: () => 'active', hasStartedClosing: () => false } as Session;
    let suppressedDuringClose = false;
    let suppressing = false;
    const closeSessionIfCurrent = vi.fn(async () => {
      suppressedDuringClose = suppressing;
      return 'closed' as const;
    });
    const close = createOrcaIdleRuntimeClose({ getSession: () => session, closeSessionIfCurrent },
      async (_sessionId, task) => {
        suppressing = true;
        try { return await task(); } finally { suppressing = false; }
      });

    await expect(close('worker-session-1')).resolves.toBe(true);

    expect(closeSessionIfCurrent).toHaveBeenCalledWith(session, 'runtime-refresh', { onlyIfIdle: true });
    expect(suppressedDuringClose).toBe(true);
  });
  it.each(['native-work', 'probe-failed', 'close-refused', 'new-turn'] as const)(
    'retains the runtime/release marker on %s and releases after it settles', async (kind) => {
      const { deps, session, watcher } = createDeps();
      if (kind === 'native-work') session.hasLiveBackgroundWork.mockResolvedValueOnce(true);
      if (kind === 'probe-failed') session.hasLiveBackgroundWork.mockRejectedValueOnce(new Error('unknown'));
      if (kind === 'close-refused') vi.mocked(deps.closeSession).mockResolvedValueOnce(false);
      if (kind === 'new-turn') session.hasLiveBackgroundWork.mockImplementationOnce(async () => {
        session.getTurnGeneration.mockReturnValue(2);
        return false;
      });
      await watcher.scanNow();
      expect(deps.markReleased).not.toHaveBeenCalled();
      expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
      await watcher.scanNow();
      expect(deps.markReleased).toHaveBeenCalledOnce();
      expect(deps.broadcastWorkerChanged).toHaveBeenCalledOnce();
    },
  );
  it('does not scan when idle release is disabled', async () => {
    const { deps, watcher } = createDeps({
      readIdleReleaseMinutes: vi.fn(() => 0),
    });

    await watcher.scanNow();

    expect(deps.listCandidates).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
  });

  it.each(ORCA_IDLE_RELEASE_STATUSES)(
    'releases an inactive %s worker and broadcasts once',
    async (status) => {
      const candidate = createCandidate({ status });
      const { deps, watcher } = createDeps({
        listCandidates: vi.fn(async () => [candidate]),
      });

      await watcher.scanNow();

      expect(deps.listCandidates).toHaveBeenCalledWith(60_000);
      expect(deps.closeSession).toHaveBeenCalledWith(candidate.sessionId);
      expect(deps.markReleased).toHaveBeenCalledWith(candidate, 120_000);
      expect(deps.broadcastWorkerChanged).toHaveBeenCalledOnce();
      expect(deps.broadcastWorkerChanged).toHaveBeenCalledWith(candidate.leadSessionId);
      expect(deps.log.info).toHaveBeenCalledWith(
        'idleWatcher: released worker',
        expect.objectContaining({ workerId: candidate.id }),
      );
    },
  );

  it('delays a worker with a live turn instead of releasing it', async () => {
    const { deps, session, watcher } = createDeps();
    session.isTurnRunning.mockReturnValue(true);

    await watcher.scanNow();

    expect(deps.touchWorker).toHaveBeenCalledWith(expect.objectContaining({ id: 'worker-1' }), 120_000);
    expect(deps.markReleased).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
  });

  it('leaves a worker untouched when this process does not own its runtime', async () => {
    const { deps, watcher } = createDeps({
      getSession: vi.fn(() => null),
    });

    await watcher.scanNow();

    expect(deps.withSessionLock).toHaveBeenCalledWith('worker-session-1', expect.any(Function));
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
    expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
  });

  it('delays a terminal worker with queued follow-up input', async () => {
    const candidate = createCandidate({ status: 'done' });
    const { deps, watcher } = createDeps({
      listCandidates: vi.fn(async () => [candidate]),
      hasPendingInput: vi.fn(async () => true),
    });

    await watcher.scanNow();

    expect(deps.touchWorker).toHaveBeenCalledWith(candidate, 120_000);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
    expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
  });

  it('rechecks the live turn after waiting for the session lock', async () => {
    const { deps, session, watcher } = createDeps();
    deps.withSessionLock = vi.fn(async (_sessionId, task) => {
      session.isTurnRunning.mockReturnValue(true);
      return task();
    });

    await watcher.scanNow();

    expect(deps.touchWorker).toHaveBeenCalledWith(expect.objectContaining({ id: 'worker-1' }), 120_000);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
  });

  it('skips workers that already have a release marker', async () => {
    const { deps, watcher } = createDeps({
      listCandidates: vi.fn(async () => [createCandidate({ idleSince: 90_000 })]),
    });

    await watcher.scanNow();

    expect(deps.markReleased).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
  });

  it('does not broadcast when worker state changes before the release marker is written', async () => {
    const { deps, watcher } = createDeps({
      markReleased: vi.fn(async () => false),
    });

    await watcher.scanNow();

    expect(deps.closeSession).toHaveBeenCalledOnce();
    expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
  });

  it('leaves the worker unmarked and retryable when closing the runtime fails', async () => {
    const { deps, watcher } = createDeps({
      closeSession: vi.fn(async () => {
        throw new Error('close failed');
      }),
    });

    await watcher.scanNow();

    expect(deps.markReleased).not.toHaveBeenCalled();
    expect(deps.broadcastWorkerChanged).not.toHaveBeenCalled();
    expect(deps.log.warn).toHaveBeenCalledWith(
      'idleWatcher: release worker failed',
      expect.objectContaining({ workerId: 'worker-1', err: 'close failed' }),
    );
  });

  it.each([
    ['a host turn still settling or asking for permission', 'host-busy'],
    ['a running background task', 'background-task'],
    ['a pending wake continuation', 'wake-continuation'],
    ['a runtime that cannot resume after close', 'not-resumable'],
    ['an async answer being delivered', 'answer-in-flight'],
  ] as const)('keeps a Worker with %s and defers it by one idle period', async (_label, kind) => {
    const { deps, session, watcher } = createDeps();
    if (kind === 'host-busy') vi.mocked(deps.isHostBusy).mockReturnValue(true);
    if (kind === 'background-task') session.listBackgroundTasks.mockReturnValue([{ taskId: 'build' }]);
    if (kind === 'wake-continuation') session.countPendingWakeContinuations.mockReturnValue(1);
    if (kind === 'not-resumable') session.canResumeAfterClose.mockReturnValue(false);
    if (kind === 'answer-in-flight') {
      session.manageAsyncUserQuestions.mockReturnValue({ questions: [{ status: 'answer_in_flight' }] } as never);
    }

    await watcher.scanNow();

    if (kind === 'host-busy') expect(deps.isHostBusy).toHaveBeenCalledWith('worker-session-1');
    expect(deps.touchWorker).toHaveBeenCalledWith(expect.objectContaining({ id: 'worker-1' }), 120_000);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
  });

  it('gives a Worker with an unanswered question the longer question window before releasing it', async () => {
    const candidate = createCandidate({ updatedAt: 0, lastActiveAt: 0 });
    let now = 31 * 60_000;
    const { deps, session, watcher } = createDeps({
      readIdleReleaseMinutes: vi.fn(() => 30),
      listCandidates: vi.fn(async () => [candidate]),
      now: vi.fn(() => now),
    });
    session.manageAsyncUserQuestions.mockReturnValue({ questions: [{ status: 'pending' }] } as never);

    await watcher.scanNow();
    now = 119 * 60_000;
    await watcher.scanNow();

    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.touchWorker).not.toHaveBeenCalled();

    now = 121 * 60_000;
    await watcher.scanNow();

    expect(deps.closeSession).toHaveBeenCalledOnce();
    expect(deps.markReleased).toHaveBeenCalledWith(candidate, 121 * 60_000);
    expect(deps.log.info).toHaveBeenCalledWith('idleWatcher: released worker',
      expect.objectContaining({ idleThresholdMin: 120 }));
  });

  it.each([
    ['a runtime still waiting for its native session id', 'pending-native-id'],
    ['a runtime that is aborting', 'aborting'],
  ] as const)('keeps %s', async (_label, kind) => {
    const { deps, session, watcher } = createDeps();
    if (kind === 'pending-native-id') session.sdkSessionId = '<pending>';
    if (kind === 'aborting') session.getStatus.mockReturnValue('aborting');

    await watcher.scanNow();

    expect(deps.touchWorker).toHaveBeenCalledWith(expect.objectContaining({ id: 'worker-1' }), 120_000);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it('releases an errored runtime without asking it for questions it can no longer list', async () => {
    const { deps, session, watcher } = createDeps();
    session.getStatus.mockReturnValue('error');
    session.manageAsyncUserQuestions.mockImplementation(() => {
      throw new Error('Session is not active');
    });

    await watcher.scanNow();

    expect(deps.closeSession).toHaveBeenCalledOnce();
    expect(deps.markReleased).toHaveBeenCalledOnce();
  });

  it('finishes tearing down a half-closed errored runtime even when it could not be resumed', async () => {
    const { deps, session, watcher } = createDeps();
    session.getStatus.mockReturnValue('error');
    session.hasStartedClosing.mockReturnValue(true);
    session.canResumeAfterClose.mockReturnValue(false);

    await watcher.scanNow();

    expect(deps.closeSession).toHaveBeenCalledOnce();
    expect(deps.markReleased).toHaveBeenCalledOnce();
  });

  it('measures idleness from the latest Worker or task activity rather than the Worker row alone', async () => {
    const { deps, watcher } = createDeps({
      listCandidates: vi.fn(async () => [createCandidate({ updatedAt: 1, lastActiveAt: 90_000 })]),
    });

    await watcher.scanNow();

    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.touchWorker).not.toHaveBeenCalled();
  });

  it('leaves a Worker untouched when its runtime turns out to run on another computer', async () => {
    const { deps, session, watcher } = createDeps();
    session.remoteHostId = 'remote-host-1';

    await watcher.scanNow();

    expect(deps.touchWorker).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
  });

  it.each([
    ['its task became active again', { lastActiveAt: 110_000 }],
    ['another writer changed its row', { updatedAt: 2 }],
    ['it was acknowledged meanwhile', { status: 'idle' as const, idleSince: 100_000 }],
  ])('re-reads the Worker under the task lock and keeps it when %s after the scan listed it', async (_label, change) => {
    const { deps, watcher } = createDeps({
      readCandidate: vi.fn(async () => createCandidate(change)),
    });

    await watcher.scanNow();

    expect(deps.readCandidate).toHaveBeenCalledWith('worker-1');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
    expect(deps.touchWorker).not.toHaveBeenCalled();
  });

  it('keeps a Worker whose row disappeared or moved to another computer before the release', async () => {
    const { deps, watcher } = createDeps({ readCandidate: vi.fn(async () => null) });

    await watcher.scanNow();

    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.touchWorker).not.toHaveBeenCalled();
  });

  it('does not close a Worker when auto-release is turned off while it is being checked', async () => {
    const { deps, watcher } = createDeps({
      readIdleReleaseMinutes: vi.fn().mockReturnValueOnce(1).mockReturnValue(0),
    });

    await watcher.scanNow();

    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
  });

  it('does not close a Worker that asked a question while waiting for queued input to be checked', async () => {
    const { deps, session, watcher } = createDeps({
      hasPendingInput: vi.fn(async () => {
        session.manageAsyncUserQuestions.mockReturnValue({ questions: [{ status: 'pending' }] } as never);
        return false;
      }),
    });

    await watcher.scanNow();

    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.markReleased).not.toHaveBeenCalled();
  });

  it('reads the idle minutes asynchronously and treats non-finite values as disabled', async () => {
    const enabled = createDeps({ readIdleReleaseMinutes: vi.fn(async () => 1) });
    await enabled.watcher.scanNow();
    expect(enabled.deps.markReleased).toHaveBeenCalledOnce();

    const invalid = createDeps({ readIdleReleaseMinutes: vi.fn(async () => Number.NaN) });
    await invalid.watcher.scanNow();
    expect(invalid.deps.listCandidates).not.toHaveBeenCalled();
  });

  it('stops releasing the remaining Workers once the watcher is stopped mid-scan', async () => {
    const first = createCandidate({ id: 'worker-1', sessionId: 'worker-session-1' });
    const second = createCandidate({ id: 'worker-2', sessionId: 'worker-session-2' });
    const { deps, watcher } = createDeps({ listCandidates: vi.fn(async () => [first, second]) });
    vi.mocked(deps.closeSession).mockImplementationOnce(async () => {
      watcher.stop();
      return true;
    });

    await watcher.scanNow();

    expect(deps.closeSession).toHaveBeenCalledOnce();
    expect(deps.closeSession).toHaveBeenCalledWith('worker-session-1');
  });

  it('uses the injected interval and stops future scans', async () => {
    vi.useFakeTimers();
    const listCandidates = vi.fn(async () => []);
    const { watcher } = createDeps({ listCandidates });

    watcher.start();
    await vi.advanceTimersByTimeAsync(25);
    expect(listCandidates).toHaveBeenCalledOnce();

    watcher.stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(listCandidates).toHaveBeenCalledOnce();
  });
});
