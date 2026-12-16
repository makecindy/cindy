// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  type ProjectImportJob,
} from '@cindy/maker-shared/project-alias-sync';
import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  applyMobileProjectImportsSnapshot,
  cancelMobileProjectImportJob,
  dismissMobileProjectImportJob,
  formatMobileProjectCloneProgress,
  formatMobileProjectImportFailure,
  refreshMobileProjectImports,
  removeMobileDeviceProjectImports,
  resetMobileProjectImportStoreForTests,
  retryMobileProjectImportJob,
  subscribeMobileProjectImportCompletion,
  upsertMobileProjectImport,
  useMobileProjectImports,
  type ScopedMobileProjectImportJob,
} from '@/session/projectImportStore';

const h = vi.hoisted(() => ({
  snapshots: new Map<string, { settingsVersion?: number }>(),
}));

vi.mock('@/session/remoteProjectAliases', () => ({
  remoteProjectAliasesSnapshot: () => h.snapshots,
}));

function makeJob(overrides: Partial<ProjectImportJob> = {}): ProjectImportJob {
  return {
    id: 'imp-1',
    name: 'Cindy',
    repositoryUrl: 'https://github.com/makecindy/cindy.git',
    directory: '/Users/dev/Projects/Cindy',
    shallow: false,
    icon: null,
    status: 'cloning',
    progress: { phase: 'receiving', percent: 50, bytesText: '20.00 MiB', rateText: '4.00 MiB/s' },
    startedAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('mobile projectImportStore', () => {
  const OWNER_STAMP = { dataOwnerId: 'acct-1', ownerGeneration: 1 };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    authOwnerTesting.reset();
    resetMobileProjectImportStoreForTests();
    h.snapshots.clear();
    setMobileAuthOwner('acct-1', 'global');
  });

  afterEach(() => {
    resetMobileProjectImportStoreForTests();
    authOwnerTesting.reset();
  });

  it('tracks jobs per device, emits completion once, and isolates across account switches', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    let observedAll: readonly ScopedMobileProjectImportJob[] = [];
    let observedDevA: readonly ScopedMobileProjectImportJob[] = [];

    function Harness() {
      observedAll = useMobileProjectImports();
      observedDevA = useMobileProjectImports('dev-a');
      return null;
    }

    const completions: Array<{ deviceId: string; createdDirectory: string }> = [];
    const off = subscribeMobileProjectImportCompletion((event) => {
      completions.push({ deviceId: event.deviceId, createdDirectory: event.createdDirectory });
    });

    try {
      act(() => {
        root.render(createElement(Harness));
      });
      expect(observedAll).toEqual([]);

      act(() => {
        upsertMobileProjectImport('dev-a', makeJob());
        upsertMobileProjectImport('dev-b', makeJob({ id: 'imp-2', name: 'Other', startedAt: 2000 }));
      });
      expect(observedAll.map((e) => e.job.id)).toEqual(['imp-2', 'imp-1']);
      expect(observedDevA.map((e) => e.job.id)).toEqual(['imp-1']);

      act(() => {
        applyMobileProjectImportsSnapshot('dev-a', [
          makeJob({ status: 'completed', createdProjectKey: 'local:/Users/dev/Projects/Cindy' }),
        ]);
      });
      expect(completions).toEqual([{ deviceId: 'dev-a', createdDirectory: '/Users/dev/Projects/Cindy' }]);
      expect(observedDevA).toEqual([]);

      act(() => {
        applyMobileProjectImportsSnapshot('dev-a', [
          makeJob({ status: 'completed', createdProjectKey: 'local:/Users/dev/Projects/Cindy' }),
        ]);
      });
      expect(completions).toHaveLength(1);

      act(() => {
        removeMobileDeviceProjectImports('dev-b');
      });
      expect(observedAll).toEqual([]);

      act(() => {
        upsertMobileProjectImport('dev-a', makeJob({ id: 'imp-3' }));
      });
      expect(observedAll).toHaveLength(1);

      act(() => {
        setMobileAuthOwner('acct-2', 'global');
      });
      expect(observedAll).toEqual([]);
    } finally {
      off();
      act(() => root.unmount());
    }
  });

  it('invokes list, cancel, dismiss, and retry channels against v12 hosts', async () => {
    const invoke = vi.fn();
    h.snapshots.set('dev-old', { settingsVersion: 11 });
    h.snapshots.set('dev-new', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });

    await refreshMobileProjectImports('dev-old', invoke);
    expect(invoke).not.toHaveBeenCalled();

    const active = makeJob();
    invoke.mockResolvedValueOnce([active]);
    await refreshMobileProjectImports('dev-new', invoke);
    expect(invoke).toHaveBeenCalledWith('dev-new', PROJECT_IMPORTS_LIST_CHANNEL, [], { background: true });

    invoke.mockResolvedValueOnce({ ok: true });
    expect(await cancelMobileProjectImportJob('dev-new', 'imp-1', invoke, OWNER_STAMP)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('dev-new', PROJECT_IMPORTS_CANCEL_CHANNEL, [
      { importId: 'imp-1', ...OWNER_STAMP },
    ]);

    const failed = makeJob({ id: 'imp-fail', status: 'failed', errorCode: 'network_error', shallow: true });
    const retried = makeJob({ id: 'imp-retry', status: 'cloning', shallow: true });
    invoke.mockResolvedValueOnce({ importJob: retried });
    expect(await retryMobileProjectImportJob('dev-new', failed, invoke, OWNER_STAMP)).toEqual(retried);
    expect(invoke).toHaveBeenCalledWith('dev-new', PROJECT_SETTINGS_SET_CHANNEL, [
      expect.objectContaining({
        create: true,
        asyncImport: true,
        replaceImportId: 'imp-fail',
        shallow: true,
        repositoryUrl: failed.repositoryUrl,
      }),
    ]);

    invoke.mockResolvedValueOnce({ ok: true });
    expect(await dismissMobileProjectImportJob('dev-new', 'imp-retry', invoke, OWNER_STAMP)).toBe(true);
    expect(invoke).toHaveBeenCalledWith('dev-new', PROJECT_IMPORTS_DISMISS_CHANNEL, [
      { importId: 'imp-retry', ...OWNER_STAMP },
    ]);
  });

  it('formats mobile progress and failure copy', () => {
    const t = ((key: string) => key) as unknown as TFunction;
    expect(formatMobileProjectCloneProgress(undefined, t)).toBe(
      'settings.projectInfo.importProgress.connecting',
    );
    expect(
      formatMobileProjectCloneProgress(
        { phase: 'receiving', percent: 75, bytesText: '30 MiB', rateText: '6 MiB/s' },
        t,
      ),
    ).toBe('settings.projectInfo.importProgress.phase.receiving 75% · 30 MiB · 6 MiB/s');
    expect(formatMobileProjectImportFailure('git_missing', t)).toBe(
      'settings.projectInfo.importErrors.gitMissing',
    );
    expect(formatMobileProjectImportFailure('not_found', t)).toBe(
      'settings.projectInfo.importErrors.notFound',
    );
    expect(formatMobileProjectImportFailure(undefined, t)).toBe(
      'settings.projectInfo.importErrors.unknown',
    );
  });

  it('keeps cancel and dismiss non-optimistic so failures leave store untouched without clobbering newer pushes', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    let observed: readonly ScopedMobileProjectImportJob[] = [];
    function Harness() {
      observed = useMobileProjectImports('dev-new');
      return null;
    }
    const invoke = vi.fn();
    h.snapshots.set('dev-new', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });

    try {
      act(() => {
        root.render(createElement(Harness));
      });

      act(() => {
        upsertMobileProjectImport('dev-new', makeJob({ id: 'mob-cancel', status: 'cloning' }));
      });
      invoke.mockResolvedValueOnce({ ok: false });
      await act(async () => {
        expect(await cancelMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP)).toBe(false);
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(observed[0]?.job.status).toBe('cloning');

      let resolveCancel!: (value: { ok: boolean }) => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise<{ ok: boolean }>((resolve) => {
            resolveCancel = resolve;
          }),
      );
      let pendingCancel!: Promise<boolean>;
      act(() => {
        pendingCancel = cancelMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP);
      });
      expect(observed[0]?.job.status).toBe('cloning');
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [
          makeJob({ id: 'mob-cancel', status: 'failed', errorCode: 'auth_failed' }),
        ]);
      });
      await act(async () => {
        resolveCancel({ ok: false });
        expect(await pendingCancel).toBe(false);
      });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(observed[0]?.job).toMatchObject({ status: 'failed', errorCode: 'auth_failed' });

      invoke.mockResolvedValueOnce({ ok: false });
      await act(async () => {
        expect(await dismissMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP)).toBe(false);
      });
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(observed.map((e) => e.job.id)).toEqual(['mob-cancel']);

      invoke.mockRejectedValueOnce(new Error('network down'));
      await act(async () => {
        await expect(
          dismissMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP),
        ).rejects.toThrow('network down');
      });
      expect(invoke).toHaveBeenCalledTimes(4);
      expect(observed.map((e) => e.job.id)).toEqual(['mob-cancel']);
    } finally {
      act(() => root.unmount());
    }
  });

  it('deduplicates concurrent refreshes and preserves both pre-existing and newly upserted jobs across hydration', async () => {
    const invoke = vi.fn();
    h.snapshots.set('dev-new', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });

    let observed: readonly ScopedMobileProjectImportJob[] = [];
    const container = document.createElement('div');
    const root = createRoot(container);
    function Harness() {
      observed = useMobileProjectImports('dev-new');
      return null;
    }

    try {
      act(() => {
        root.render(createElement(Harness));
      });

      let resolveList!: (value: ProjectImportJob[]) => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise<ProjectImportJob[]>((resolve) => {
            resolveList = resolve;
          }),
      );
      const refreshA = refreshMobileProjectImports('dev-new', invoke);
      const refreshB = refreshMobileProjectImports('dev-new', invoke);
      expect(refreshB).toBe(refreshA);
      expect(invoke).toHaveBeenCalledTimes(1);

      act(() => {
        upsertMobileProjectImport(
          'dev-new',
          makeJob({ id: 'mob-new', name: 'CreatedDuringRefresh', startedAt: 2000, updatedAt: 2000 }),
        );
      });

      const preExisting = makeJob({ id: 'mob-pre', name: 'PreExisting', startedAt: 1000, updatedAt: 1000 });
      await act(async () => {
        resolveList([preExisting]);
        expect(await refreshA).toBe(true);
      });
      expect(observed.map((e) => e.job.id)).toEqual(['mob-new', 'mob-pre']);

      let resolveStale!: (value: ProjectImportJob[]) => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise<ProjectImportJob[]>((resolve) => {
            resolveStale = resolve;
          }),
      );
      const staleRefresh = refreshMobileProjectImports('dev-new', invoke);
      const authoritative = makeJob({ id: 'mob-auth', startedAt: 3000, updatedAt: 3000 });
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [authoritative]);
      });
      await act(async () => {
        resolveStale([preExisting]);
        expect(await staleRefresh).toBe(true);
      });
      expect(observed.map((e) => e.job.id)).toEqual(['mob-auth']);
    } finally {
      act(() => root.unmount());
    }
  });

  it('preserves newer terminal or retired import state and reports completed directories when create or retry replies arrive late', async () => {
    const invoke = vi.fn();
    h.snapshots.set('dev-new', { settingsVersion: HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT });

    let observed: readonly ScopedMobileProjectImportJob[] = [];
    const container = document.createElement('div');
    const root = createRoot(container);
    function Harness() {
      observed = useMobileProjectImports('dev-new');
      return null;
    }

    try {
      act(() => {
        root.render(createElement(Harness));
      });

      const failedFast = makeJob({
        id: 'mob-fast',
        status: 'failed',
        errorCode: 'auth_failed',
        startedAt: 1000,
        updatedAt: 1050,
        finishedAt: 1050,
      });
      let failedReply: ProjectImportJob | null = null;
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [failedFast]);
        failedReply = upsertMobileProjectImport(
          'dev-new',
          makeJob({ id: 'mob-fast', status: 'cloning', startedAt: 1000, updatedAt: 1000 }),
        );
      });
      expect(failedReply).toMatchObject({ id: 'mob-fast', status: 'failed', errorCode: 'auth_failed' });
      expect(observed[0]?.job).toMatchObject({ id: 'mob-fast', status: 'failed', errorCode: 'auth_failed' });

      const completedFast = makeJob({
        id: 'mob-done',
        status: 'completed',
        createdProjectKey: 'local:/Projects/Cindy-Mobile',
        startedAt: 2000,
        updatedAt: 2050,
        finishedAt: 2050,
      });
      let completedReply: ProjectImportJob | null = null;
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [completedFast]);
        applyMobileProjectImportsSnapshot('dev-new', []);
        completedReply = upsertMobileProjectImport(
          'dev-new',
          makeJob({ id: 'mob-done', status: 'cloning', startedAt: 2000, updatedAt: 2000 }),
        );
      });
      expect(completedReply).toMatchObject({
        id: 'mob-done',
        status: 'completed',
        createdProjectKey: 'local:/Projects/Cindy-Mobile',
      });
      expect(observed).toEqual([]);

      let retiredReply: ProjectImportJob | null = makeJob();
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [makeJob({ id: 'mob-cancelled', status: 'cloning' })]);
        applyMobileProjectImportsSnapshot('dev-new', []);
        retiredReply = upsertMobileProjectImport(
          'dev-new',
          makeJob({ id: 'mob-cancelled', status: 'cloning' }),
        );
      });
      expect(retiredReply).toBeNull();
      expect(observed).toEqual([]);

      let resolveRetry!: (value: { importJob: ProjectImportJob }) => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise<{ importJob: ProjectImportJob }>((resolve) => {
            resolveRetry = resolve;
          }),
      );
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [failedFast]);
      });
      const pendingRetry = retryMobileProjectImportJob('dev-new', failedFast, invoke, OWNER_STAMP);
      const retryFailed = makeJob({
        id: 'mob-retry-2',
        status: 'failed',
        errorCode: 'not_found',
        startedAt: 3000,
        updatedAt: 3010,
        finishedAt: 3010,
      });
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [retryFailed]);
      });
      await act(async () => {
        resolveRetry({
          importJob: makeJob({ id: 'mob-retry-2', status: 'cloning', startedAt: 3000, updatedAt: 3000 }),
        });
        expect(await pendingRetry).toMatchObject({
          id: 'mob-retry-2',
          status: 'failed',
          errorCode: 'not_found',
        });
      });
      expect(observed).toHaveLength(1);
      expect(observed[0]?.job).toMatchObject({ id: 'mob-retry-2', status: 'failed', errorCode: 'not_found' });
    } finally {
      act(() => root.unmount());
    }
  });
});
