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

  it('keeps cancel and dismiss non-optimistic so failures leave store untouched and never trigger stale follow-up refreshes', async () => {
    const cloning = makeJob({ id: 'imp-cancel', status: 'cloning' });
    upsertProjectImport(null, cloning);

    const cancelGate = deferred<{ ok: boolean }>();
    cancelImport.mockImplementationOnce(() => cancelGate.promise);
    const pendingCancel = cancelProjectImportJob(null, 'imp-cancel', OWNER);
    expect(readVisibleJobs()[0]?.job.status).toBe('cloning');
    cancelGate.resolve({ ok: false });
    expect(await pendingCancel).toBe(false);
    expect(listImports).not.toHaveBeenCalled();
    expect(readVisibleJobs()[0]?.job.status).toBe('cloning');

    const raceGate = deferred<{ ok: boolean }>();
    cancelImport.mockImplementationOnce(() => raceGate.promise);
    const pendingRace = cancelProjectImportJob(null, 'imp-cancel', OWNER);
    const newerFailed = makeJob({ id: 'imp-cancel', status: 'failed', errorCode: 'auth_failed' });
    applyProjectImportsSnapshot(null, [newerFailed]);
    expect(readVisibleJobs()[0]?.job.status).toBe('failed');
    raceGate.resolve({ ok: false });
    expect(await pendingRace).toBe(false);
    expect(listImports).not.toHaveBeenCalled();
    expect(readVisibleJobs()[0]?.job).toMatchObject({ status: 'failed', errorCode: 'auth_failed' });

    dismissImport.mockResolvedValueOnce({ ok: false });
    expect(await dismissProjectImportJob(null, 'imp-cancel', OWNER)).toBe(false);
    expect(listImports).not.toHaveBeenCalled();
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-cancel']);

    dismissImport.mockRejectedValueOnce(new Error('IPC error'));
    await expect(dismissProjectImportJob(null, 'imp-cancel', OWNER)).rejects.toThrow('IPC error');
    expect(listImports).not.toHaveBeenCalled();
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-cancel']);

    h.remoteSnapshots.set('dev-1', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });
    upsertProjectImport('dev-1', makeJob({ id: 'rem-1', status: 'cloning' }));
    remoteInvoke.mockResolvedValueOnce({ ok: true });
    expect(await cancelProjectImportJob('dev-1', 'rem-1', OWNER)).toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', PROJECT_IMPORTS_CANCEL_CHANNEL, [
      { importId: 'rem-1', ...OWNER },
    ]);
    expect(readVisibleJobs().find((e) => e.job.id === 'rem-1')?.job.status).toBe('cancelling');

    remoteInvoke.mockResolvedValueOnce({ ok: true });
    expect(await dismissProjectImportJob('dev-1', 'rem-1', OWNER)).toBe(true);
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', PROJECT_IMPORTS_DISMISS_CHANNEL, [
      { importId: 'rem-1', ...OWNER },
    ]);
    expect(readVisibleJobs().some((e) => e.job.id === 'rem-1')).toBe(false);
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

  it('deduplicates concurrent refreshes and keeps single-job mutations from discarding initial hydration', async () => {
    h.remoteSnapshots.set('dev-1', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });
    const listGate = deferred<ProjectImportJob[]>();
    remoteInvoke.mockImplementationOnce(() => listGate.promise);

    const refreshA = refreshProjectImports('dev-1');
    const refreshB = refreshProjectImports('dev-1');
    expect(refreshB).toBe(refreshA);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    const createdDuringRefresh = makeJob({
      id: 'imp-new',
      name: 'NewDuringRefresh',
      status: 'cloning',
      startedAt: 2000,
      updatedAt: 2000,
    });
    upsertProjectImport('dev-1', createdDuringRefresh);

    const preExisting = makeJob({
      id: 'imp-existing',
      name: 'PreExisting',
      status: 'cloning',
      startedAt: 1000,
      updatedAt: 1000,
    });
    listGate.resolve([preExisting]);
    expect(await refreshA).toBe(true);
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-new', 'imp-existing']);

    const fullPushGate = deferred<ProjectImportJob[]>();
    remoteInvoke.mockImplementationOnce(() => fullPushGate.promise);
    const pendingStaleRefresh = refreshProjectImports('dev-1');
    const authoritative = makeJob({
      id: 'imp-authoritative',
      name: 'Authoritative',
      status: 'cloning',
      startedAt: 3000,
      updatedAt: 3000,
    });
    applyProjectImportsSnapshot('dev-1', [authoritative]);
    fullPushGate.resolve([preExisting]);
    expect(await pendingStaleRefresh).toBe(true);
    expect(readVisibleJobs().map((e) => e.job.id)).toEqual(['imp-authoritative']);
  });

  it('preserves newer terminal or retired import state and reports completed directories when create or retry replies arrive late', async () => {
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
    expect(upsertProjectImport(null, initialCloning)).toMatchObject({
      id: 'imp-fast-fail',
      status: 'failed',
      errorCode: 'auth_failed',
    });
    expect(readVisibleJobs()[0]?.job).toMatchObject({
      id: 'imp-fast-fail',
      status: 'failed',
      errorCode: 'auth_failed',
    });

    const completedJob = makeJob({
      id: 'imp-fast-done',
      status: 'completed',
      createdProjectKey: 'local:/Projects/Cindy-Actual',
      startedAt: 2000,
      updatedAt: 2020,
      finishedAt: 2020,
    });
    applyProjectImportsSnapshot(null, [completedJob]);
    expect(
      upsertProjectImport(
        null,
        makeJob({ id: 'imp-fast-done', status: 'cloning', startedAt: 2000, updatedAt: 2000 }),
      ),
    ).toMatchObject({
      id: 'imp-fast-done',
      status: 'completed',
      createdProjectKey: 'local:/Projects/Cindy-Actual',
    });
    expect(readVisibleJobs().some((e) => e.job.id === 'imp-fast-done')).toBe(false);

    applyProjectImportsSnapshot(null, []);
    expect(
      upsertProjectImport(
        null,
        makeJob({ id: 'imp-fast-done', status: 'cloning', startedAt: 2000, updatedAt: 2000 }),
      ),
    ).toMatchObject({
      id: 'imp-fast-done',
      status: 'completed',
      createdProjectKey: 'local:/Projects/Cindy-Actual',
    });
    expect(readVisibleJobs().some((e) => e.job.id === 'imp-fast-done')).toBe(false);

    applyProjectImportsSnapshot(null, [makeJob({ id: 'imp-cancelled', status: 'cloning' })]);
    applyProjectImportsSnapshot(null, []);
    expect(upsertProjectImport(null, makeJob({ id: 'imp-cancelled', status: 'cloning' }))).toBeNull();
    expect(readVisibleJobs().some((e) => e.job.id === 'imp-cancelled')).toBe(false);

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
    expect(await pendingRetry).toMatchObject({
      id: 'imp-retry-new',
      status: 'failed',
      errorCode: 'not_found',
    });
    expect(readVisibleJobs()).toHaveLength(1);
    expect(readVisibleJobs()[0]?.job).toMatchObject({
      id: 'imp-retry-new',
      status: 'failed',
      errorCode: 'not_found',
    });
  });
});
