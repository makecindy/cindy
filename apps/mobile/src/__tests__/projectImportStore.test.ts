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
    expect(formatMobileProjectImportFailure('not_found', t)).toBe(
      'settings.projectInfo.importErrors.notFound',
    );
    expect(formatMobileProjectImportFailure(undefined, t)).toBe(
      'settings.projectInfo.importErrors.unknown',
    );
  });

  it('rolls back optimistic cancel and dismiss on { ok: false } or errors without clobbering newer pushes', async () => {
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
      invoke.mockRejectedValueOnce(new Error('offline'));
      await act(async () => {
        expect(await cancelMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP)).toBe(false);
      });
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
      expect(observed[0]?.job.status).toBe('cancelling');
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [
          makeJob({ id: 'mob-cancel', status: 'failed', errorCode: 'auth_failed' }),
        ]);
      });
      await act(async () => {
        resolveCancel({ ok: false });
        expect(await pendingCancel).toBe(false);
      });
      expect(observed[0]?.job).toMatchObject({ status: 'failed', errorCode: 'auth_failed' });

      invoke.mockResolvedValueOnce({ ok: false });
      invoke.mockRejectedValueOnce(new Error('offline'));
      await act(async () => {
        expect(await dismissMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP)).toBe(false);
      });
      expect(observed.map((e) => e.job.id)).toEqual(['mob-cancel']);

      invoke.mockRejectedValueOnce(new Error('network down'));
      invoke.mockRejectedValueOnce(new Error('offline'));
      await act(async () => {
        await expect(
          dismissMobileProjectImportJob('dev-new', 'mob-cancel', invoke, OWNER_STAMP),
        ).rejects.toThrow('network down');
      });
      expect(observed.map((e) => e.job.id)).toEqual(['mob-cancel']);
    } finally {
      act(() => root.unmount());
    }
  });

  it('preserves newer import state across late create/retry replies and mid-refresh pushes', async () => {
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
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [failedFast]);
        upsertMobileProjectImport(
          'dev-new',
          makeJob({ id: 'mob-fast', status: 'cloning', startedAt: 1000, updatedAt: 1000 }),
        );
      });
      expect(observed[0]?.job).toMatchObject({ id: 'mob-fast', status: 'failed', errorCode: 'auth_failed' });

      const completedFast = makeJob({
        id: 'mob-done',
        status: 'completed',
        createdProjectKey: 'local:/Projects/Cindy',
        startedAt: 2000,
        updatedAt: 2050,
        finishedAt: 2050,
      });
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [completedFast]);
        applyMobileProjectImportsSnapshot('dev-new', []);
        upsertMobileProjectImport(
          'dev-new',
          makeJob({ id: 'mob-done', status: 'cloning', startedAt: 2000, updatedAt: 2000 }),
        );
      });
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
        await pendingRetry;
      });
      expect(observed).toHaveLength(1);
      expect(observed[0]?.job).toMatchObject({ id: 'mob-retry-2', status: 'failed', errorCode: 'not_found' });

      const cloning = makeJob({ id: 'mob-stale', status: 'cloning', startedAt: 4000, updatedAt: 4000 });
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [cloning]);
      });
      let resolveRefresh!: (value: ProjectImportJob[]) => void;
      invoke.mockResolvedValueOnce({ ok: false });
      invoke.mockImplementationOnce(
        () =>
          new Promise<ProjectImportJob[]>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      let pendingCancel!: Promise<boolean>;
      act(() => {
        pendingCancel = cancelMobileProjectImportJob('dev-new', 'mob-stale', invoke, OWNER_STAMP);
      });
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
      const newerPush = makeJob({ id: 'mob-newer', status: 'cloning', startedAt: 5000, updatedAt: 5000 });
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [newerPush]);
      });
      await act(async () => {
        resolveRefresh([cloning]);
        expect(await pendingCancel).toBe(false);
      });
      expect(observed.map((e) => e.job.id)).toEqual(['mob-newer']);

      let rejectDismiss!: (error: Error) => void;
      invoke.mockImplementationOnce(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectDismiss = reject;
          }),
      );
      let pendingDismiss!: Promise<boolean>;
      act(() => {
        pendingDismiss = dismissMobileProjectImportJob('dev-new', 'mob-newer', invoke, OWNER_STAMP);
      });
      const pushedReplacement = makeJob({ id: 'mob-after-throw', status: 'cloning', startedAt: 6000, updatedAt: 6000 });
      act(() => {
        applyMobileProjectImportsSnapshot('dev-new', [pushedReplacement]);
      });
      const callsBeforeReject = invoke.mock.calls.length;
      await act(async () => {
        rejectDismiss(new Error('rpc error'));
        await expect(pendingDismiss).rejects.toThrow('rpc error');
      });
      expect(invoke).toHaveBeenCalledTimes(callsBeforeReject);
      expect(observed.map((e) => e.job.id)).toEqual(['mob-after-throw']);
    } finally {
      act(() => root.unmount());
    }
  });
});
