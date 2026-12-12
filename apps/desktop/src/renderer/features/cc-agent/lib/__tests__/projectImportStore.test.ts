// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
  type ProjectImportJob,
} from '@cindy/maker-shared/project-alias-sync';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  applyProjectImportsSnapshot,
  cancelProjectImportJob,
  dismissProjectImportJob,
  pruneRemoteDeviceProjectImports,
  refreshProjectImports,
  resetProjectImportStoreForTests,
  retryProjectImportJob,
  startProjectImportsSubscription,
  upsertProjectImport,
  useAllProjectImports,
  type ScopedProjectImportJob,
} from '../projectImportStore';

const h = vi.hoisted(() => ({
  remoteSnapshots: new Map<string, { settingsVersion?: number }>(),
}));

vi.mock('../../../device-link/remoteProjectAliases', () => ({
  remoteProjectAliases: {
    getSnapshot: () => h.remoteSnapshots,
  },
}));

function makeJob(overrides: Partial<ProjectImportJob> = {}): ProjectImportJob {
  return {
    id: 'imp-1',
    name: 'Cindy',
    repositoryUrl: 'https://github.com/makecindy/cindy.git',
    directory: '/Projects/Cindy',
    shallow: false,
    icon: null,
    status: 'cloning',
    progress: { phase: 'receiving', percent: 35, bytesText: '12 MiB', rateText: '3 MiB/s' },
    startedAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('desktop projectImportStore', () => {
  const OWNER = { dataOwnerId: 'acct-1', ownerGeneration: 1 };
  let listImports: ReturnType<typeof vi.fn>;
  let cancelImport: ReturnType<typeof vi.fn>;
  let dismissImport: ReturnType<typeof vi.fn>;
  let updateInfo: ReturnType<typeof vi.fn>;
  let remoteInvoke: ReturnType<typeof vi.fn>;
  let onImportsChanged: ReturnType<typeof vi.fn>;
  let onRemotePush: ReturnType<typeof vi.fn>;

  function readVisibleJobs(): readonly ScopedProjectImportJob[] {
    const container = document.createElement('div');
    const root = createRoot(container);
    let observed: readonly ScopedProjectImportJob[] = [];
    function Harness() {
      observed = useAllProjectImports();
      return null;
    }
    act(() => {
      root.render(createElement(Harness));
    });
    act(() => {
      root.unmount();
    });
    return observed;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    dataOwnerGenerationTesting.reset();
    resetProjectImportStoreForTests();
    h.remoteSnapshots.clear();
    setDataOwnerGeneration('acct-1', 1);

    listImports = vi.fn(async () => []);
    cancelImport = vi.fn(async () => ({ ok: true }));
    dismissImport = vi.fn(async () => ({ ok: true }));
    updateInfo = vi.fn(async () => ({}));
    remoteInvoke = vi.fn(async () => []);
    onImportsChanged = vi.fn(() => () => {});
    onRemotePush = vi.fn(() => () => {});

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: {
        projectAliases: {
          listImports,
          cancelImport,
          dismissImport,
          updateInfo,
          onImportsChanged,
        },
      },
      deviceLink: {
        invoke: remoteInvoke,
        onRemotePush,
      },
    };
  });

  afterEach(() => {
    resetProjectImportStoreForTests();
    dataOwnerGenerationTesting.reset();
    vi.restoreAllMocks();
  });

  it('rolls back optimistic cancel when reply is { ok: false } and reconciles with host state', async () => {
    const cloning = makeJob({ id: 'imp-cancel', status: 'cloning' });
    upsertProjectImport(null, cloning);

    cancelImport.mockResolvedValueOnce({ ok: false });
    listImports.mockRejectedValueOnce(new Error('offline'));
    expect(await cancelProjectImportJob(null, 'imp-cancel', OWNER)).toBe(false);
    expect(readVisibleJobs()[0]?.job.status).toBe('cloning');

    const failedOnHost = makeJob({ id: 'imp-cancel', status: 'failed', errorCode: 'network_error' });
    cancelImport.mockResolvedValueOnce({ ok: false });
    listImports.mockResolvedValueOnce([failedOnHost]);
    expect(await cancelProjectImportJob(null, 'imp-cancel', OWNER)).toBe(false);
    expect(readVisibleJobs()[0]?.job).toMatchObject({ status: 'failed', errorCode: 'network_error' });
  });

  it('does not clobber a newer host push when cancel returns { ok: false } or throws', async () => {
    const cloning = makeJob({ id: 'imp-race', status: 'cloning' });
    upsertProjectImport(null, cloning);

    const gate = deferred<{ ok: boolean }>();
    cancelImport.mockImplementationOnce(() => gate.promise);

    const pending = cancelProjectImportJob(null, 'imp-race', OWNER);
    expect(readVisibleJobs()[0]?.job.status).toBe('cancelling');

    const newerFailed = makeJob({ id: 'imp-race', status: 'failed', errorCode: 'auth_failed' });
    applyProjectImportsSnapshot(null, [newerFailed]);
    expect(readVisibleJobs()[0]?.job.status).toBe('failed');

    gate.resolve({ ok: false });
    expect(await pending).toBe(false);
    expect(listImports).not.toHaveBeenCalled();
    expect(readVisibleJobs()[0]?.job).toMatchObject({ status: 'failed', errorCode: 'auth_failed' });
  });

  it('rolls back optimistic dismiss on { ok: false } or thrown error without clobbering newer pushes', async () => {
    const failed = makeJob({ id: 'imp-dismiss', status: 'failed', errorCode: 'not_found' });
    upsertProjectImport(null, failed);

    dismissImport.mockResolvedValueOnce({ ok: false });
    listImports.mockRejectedValueOnce(new Error('timeout'));
    expect(await dismissProjectImportJob(null, 'imp-dismiss', OWNER)).toBe(false);
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-dismiss']);

    dismissImport.mockRejectedValueOnce(new Error('IPC error'));
    listImports.mockRejectedValueOnce(new Error('offline'));
    await expect(dismissProjectImportJob(null, 'imp-dismiss', OWNER)).rejects.toThrow('IPC error');
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-dismiss']);

    h.remoteSnapshots.set('dev-1', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });
    upsertProjectImport('dev-1', makeJob({ id: 'rem-1', status: 'cloning' }));
    remoteInvoke.mockResolvedValueOnce({ ok: true });
    expect(await cancelProjectImportJob('dev-1', 'rem-1', OWNER)).toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', PROJECT_IMPORTS_CANCEL_CHANNEL, [
      { importId: 'rem-1', ...OWNER },
    ]);
    remoteInvoke.mockResolvedValueOnce({ ok: true });
    expect(await dismissProjectImportJob('dev-1', 'rem-1', OWNER)).toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', PROJECT_IMPORTS_DISMISS_CHANNEL, [
      { importId: 'rem-1', ...OWNER },
    ]);
  });

  it('gates remote refresh on settingsVersion >= 12, prunes offline devices, and re-hydrates local on owner switch', async () => {
    expect(await refreshProjectImports('dev-1')).toBe(false);
    expect(remoteInvoke).not.toHaveBeenCalled();

    h.remoteSnapshots.set('dev-1', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });
    remoteInvoke.mockResolvedValueOnce([makeJob({ id: 'rem-ready', name: 'RemoteReady' })]);
    expect(await refreshProjectImports('dev-1')).toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', PROJECT_IMPORTS_LIST_CHANNEL, []);
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['rem-ready']);

    upsertProjectImport(null, makeJob({ id: 'local-1' }));
    pruneRemoteDeviceProjectImports(new Set());
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['local-1']);

    listImports.mockClear();
    listImports.mockResolvedValue([]);
    const stop = startProjectImportsSubscription();
    try {
      expect(listImports).toHaveBeenCalledTimes(1);
      setDataOwnerGeneration('acct-2', 2);
      expect(listImports).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it('preserves newer terminal or retired import state when create or retry replies arrive late', async () => {
    const initialCloning = makeJob({
      id: 'imp-fast-fail',
      status: 'cloning',
      progress: { phase: 'connecting' },
      startedAt: 1000,
      updatedAt: 1000,
    });
    const pushedFailed = makeJob({
      id: 'imp-fast-fail',
      status: 'failed',
      errorCode: 'auth_failed',
      startedAt: 1000,
      updatedAt: 1050,
      finishedAt: 1050,
    });
    applyProjectImportsSnapshot(null, [pushedFailed]);
    upsertProjectImport(null, initialCloning);
    expect(readVisibleJobs()[0]?.job).toMatchObject({
      id: 'imp-fast-fail',
      status: 'failed',
      errorCode: 'auth_failed',
    });

    const completedJob = makeJob({
      id: 'imp-fast-done',
      status: 'completed',
      createdProjectKey: 'local:/Projects/Cindy',
      startedAt: 2000,
      updatedAt: 2020,
      finishedAt: 2020,
    });
    applyProjectImportsSnapshot(null, [completedJob]);
    upsertProjectImport(
      null,
      makeJob({ id: 'imp-fast-done', status: 'cloning', startedAt: 2000, updatedAt: 2000 }),
    );
    expect(readVisibleJobs().some((e) => e.job.id === 'imp-fast-done')).toBe(false);

    applyProjectImportsSnapshot(null, []);
    upsertProjectImport(
      null,
      makeJob({ id: 'imp-fast-done', status: 'cloning', startedAt: 2000, updatedAt: 2000 }),
    );
    expect(readVisibleJobs().some((e) => e.job.id === 'imp-fast-done')).toBe(false);

    const oldFailed = makeJob({
      id: 'imp-old-failed',
      status: 'failed',
      errorCode: 'network_error',
      startedAt: 3000,
      updatedAt: 3000,
    });
    const retryInitial = makeJob({
      id: 'imp-retry-new',
      status: 'cloning',
      startedAt: 4000,
      updatedAt: 4000,
    });
    const retryAlreadyFailed = makeJob({
      id: 'imp-retry-new',
      status: 'failed',
      errorCode: 'not_found',
      startedAt: 4000,
      updatedAt: 4010,
      finishedAt: 4010,
    });
    applyProjectImportsSnapshot(null, [oldFailed]);
    const retryGate = deferred<{ importJob?: ProjectImportJob }>();
    updateInfo.mockImplementationOnce(() => retryGate.promise);
    const pendingRetry = retryProjectImportJob(null, oldFailed, OWNER);
    applyProjectImportsSnapshot(null, [retryAlreadyFailed]);
    retryGate.resolve({ importJob: retryInitial });
    await pendingRetry;
    expect(readVisibleJobs()).toHaveLength(1);
    expect(readVisibleJobs()[0]?.job).toMatchObject({
      id: 'imp-retry-new',
      status: 'failed',
      errorCode: 'not_found',
    });
  });

  it('discards stale follow-up refresh from failed cancel or dismiss when newer push arrives mid-refresh', async () => {
    const cloning = makeJob({ id: 'imp-1', status: 'cloning', startedAt: 1000, updatedAt: 1000 });
    upsertProjectImport(null, cloning);

    const refreshGate1 = deferred<ProjectImportJob[]>();
    cancelImport.mockResolvedValueOnce({ ok: false });
    listImports.mockImplementationOnce(() => refreshGate1.promise);
    const pendingCancel = cancelProjectImportJob(null, 'imp-1', OWNER);
    await vi.waitFor(() => expect(listImports).toHaveBeenCalledTimes(1));

    const newerRetry = makeJob({ id: 'imp-2', name: 'Newer', status: 'cloning', startedAt: 2000, updatedAt: 2000 });
    applyProjectImportsSnapshot(null, [newerRetry]);
    refreshGate1.resolve([cloning]);
    expect(await pendingCancel).toBe(false);
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-2']);

    listImports.mockClear();
    const cancelErrorGate = deferred<{ ok: boolean }>();
    cancelImport.mockImplementationOnce(() => cancelErrorGate.promise);
    const failingCancel = cancelProjectImportJob(null, 'imp-2', OWNER);
    const failedPush = makeJob({ id: 'imp-2', name: 'Newer', status: 'failed', errorCode: 'timeout', startedAt: 2000, updatedAt: 2100 });
    applyProjectImportsSnapshot(null, [failedPush]);
    cancelErrorGate.reject(new Error('rpc failed'));
    await expect(failingCancel).rejects.toThrow('rpc failed');
    expect(listImports).not.toHaveBeenCalled();
    expect(readVisibleJobs()[0]?.job).toMatchObject({ id: 'imp-2', status: 'failed', errorCode: 'timeout' });

    const refreshGate2 = deferred<ProjectImportJob[]>();
    dismissImport.mockRejectedValueOnce(new Error('dismiss failed'));
    listImports.mockImplementationOnce(() => refreshGate2.promise);
    await expect(dismissProjectImportJob(null, 'imp-2', OWNER)).rejects.toThrow('dismiss failed');
    await vi.waitFor(() => expect(listImports).toHaveBeenCalledTimes(1));

    const replacement = makeJob({ id: 'imp-3', name: 'Replacement', status: 'cloning', startedAt: 3000, updatedAt: 3000 });
    applyProjectImportsSnapshot(null, [replacement]);
    refreshGate2.resolve([failedPush]);
    await Promise.resolve();
    await Promise.resolve();
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-3']);
  });
});
